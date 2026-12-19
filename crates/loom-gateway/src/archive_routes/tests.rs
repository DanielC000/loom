use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{link_dir, rig, scratch, skip, Rig};

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const Q: &str = "1f8fad5b-d9cb-469f-a165-70867728950e";

async fn plant(r: &Rig, sql: String) {
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
}

/// An agent in the project and one session per `(id, role, archived_at)`; a `None` time is a live session.
async fn sessions(r: &Rig, project: &str, agent: &str, rows: &[(&str, &str, Option<&str>)]) {
    let agent_id = format!("agent-{project}");
    let mut sql = format!("INSERT INTO agents (id, project_id, name) VALUES ('{agent_id}', '{project}', '{agent}');");
    for (id, role, at) in rows {
        let at = at.map_or("NULL".to_owned(), |t| format!("'{t}'"));
        sql += &format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role, archived_at) \
             VALUES ('{id}', '{project}', '{agent_id}', '/c', 't', 't', 'exited', '{role}', {at});"
        );
    }
    plant(r, sql).await;
}

fn snapshot(r: &Rig, project: &str, session: &str) {
    let dir = r.state.projects.dirs.archives.join(project);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("{session}.jsonl")), b"{}\n").unwrap();
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn ids(page: &Value) -> Vec<&str> {
    page["items"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect()
}

async fn two_projects() -> Rig {
    let r = rig().await;
    r.add_project(P, "alpha-project", "").await;
    r.add_project(Q, "beta-project", "").await;
    sessions(
        &r,
        P,
        "builder",
        &[
            ("a1", "worker", Some("2026-01-01T00:00:01.000Z")),
            ("a2", "manager", Some("2026-01-01T00:00:02.000Z")),
            ("a3", "worker", Some("2026-01-01T00:00:03.000Z")),
            ("live", "worker", None),
        ],
    )
    .await;
    sessions(&r, Q, "checker", &[("b1", "worker", Some("2026-01-01T00:00:09.000Z"))]).await;
    r
}

#[tokio::test]
async fn one_archived_session_is_its_row_then_snapshot_exists_then_the_dispatcher() {
    let r = two_projects().await;
    snapshot(&r, P, "a2");
    let (status, row) = r.call("GET", "/api/archived-sessions/a2", "").await;
    assert_eq!(status, StatusCode::OK, "{row}");
    let keys: Vec<&str> = row.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(&keys[keys.len() - 4..], ["projectName", "agentName", "snapshotExists", "dispatchedBySessionId"], "{keys:?}");
    assert_eq!(
        (&row["snapshotExists"], &row["projectName"], &row["agentName"]),
        (&json!(true), &json!("alpha-project"), &json!("builder"))
    );
    assert_eq!(row["dispatchedBySessionId"], Value::Null, "no spawn event and no parent");
    let (_, without) = r.call("GET", "/api/archived-sessions/a1", "").await;
    assert_eq!(without["snapshotExists"], false);
}

#[tokio::test]
async fn an_unknown_or_live_session_is_not_an_archived_one() {
    let r = two_projects().await;
    for id in ["ghost", "live"] {
        let (status, body) = r.call("GET", &format!("/api/archived-sessions/{id}"), "").await;
        assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "archived session not found"), "{id}");
    }
}

#[tokio::test]
async fn the_dispatcher_is_the_spawn_event_manager_else_the_parent_else_null() {
    let r = two_projects().await;
    plant(
        &r,
        "UPDATE sessions SET parent_session_id = 'moved-to' WHERE id IN ('a1', 'a2');\
         INSERT INTO orchestration_events (id, ts, manager_session_id, kind, worker_session_id, seq) VALUES ('e1', 't', 'original', 'spawn_worker', 'a1', 1);"
            .into(),
    )
    .await;
    let one = |id: &'static str| {
        let r = &r;
        async move { r.call("GET", &format!("/api/archived-sessions/{id}"), "").await.1["dispatchedBySessionId"].clone() }
    };
    assert_eq!(one("a1").await, "original", "the event outranks a parent a recycle has moved");
    assert_eq!(one("a2").await, "moved-to", "no event: the parent");
    assert_eq!(one("a3").await, Value::Null);
    let (_, page) = r.call("GET", &format!("/api/projects/{P}/archive"), "").await;
    let by_id: Vec<(&str, &Value)> =
        page["items"].as_array().unwrap().iter().map(|s| (s["id"].as_str().unwrap(), &s["dispatchedBySessionId"])).collect();
    assert_eq!(by_id, [("a3", &Value::Null), ("a2", &json!("moved-to")), ("a1", &json!("original"))]);
}

#[tokio::test]
async fn a_project_archive_is_its_archived_sessions_newest_first_with_total_and_limit() {
    let r = two_projects().await;
    snapshot(&r, P, "a3");
    let (status, page) = r.call("GET", &format!("/api/projects/{P}/archive"), "").await;
    assert_eq!(status, StatusCode::OK);
    let keys: Vec<&str> = page.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["items", "total", "limit"]);
    assert_eq!(
        (ids(&page), &page["total"], &page["limit"]),
        (vec!["a3", "a2", "a1"], &json!(3), &json!(100)),
        "live and other projects' rows are not here"
    );
    let flags: Vec<bool> = page["items"].as_array().unwrap().iter().map(|s| s["snapshotExists"].as_bool().unwrap()).collect();
    assert_eq!(flags, [true, false, false]);
    let (status, body) = r.call("GET", "/api/projects/ghost/archive", "").await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "project not found"));
}

#[tokio::test]
async fn limit_and_offset_are_read_like_number_and_the_limit_is_clamped_by_the_store() {
    let r = two_projects().await;
    let page = |query: &'static str| {
        let r = &r;
        async move { r.call("GET", &format!("/api/projects/{P}/archive{query}"), "").await.1 }
    };
    let p = page("?limit=2").await;
    assert_eq!((ids(&p), &p["total"], &p["limit"]), (vec!["a3", "a2"], &json!(3), &json!(2)));
    let p = page("?limit=2&offset=2").await;
    assert_eq!(ids(&p), ["a1"]);
    assert_eq!(page("?limit=1e0").await["limit"], 1, "scientific notation is a number, unlike parseInt");
    assert_eq!(page("?limit=1e9").await["limit"], 500, "a huge limit is clamped, not honoured");
    assert_eq!(page("?limit=0").await["limit"], 1, "zero is a number and is clamped up to one");
    assert_eq!(page("?limit=%20").await["limit"], 1, "a blank that is not empty reads as Number(' ') = 0");
    for fallback in ["?limit=", "?limit=abc", "?limit=-5", "?limit=Infinity", "?limit=1&limit=2", "?limit=NaN"] {
        assert_eq!(page(fallback).await["limit"], 100, "{fallback} falls back to the default");
    }
    assert_eq!(ids(&page("?offset=-1").await), ["a3", "a2", "a1"], "a negative offset falls back to 0");
    assert_eq!(ids(&page("?offset=abc").await), ["a3", "a2", "a1"]);
    assert_eq!(page("?offset=9").await["items"], json!([]));
    assert_eq!(page("?offset=9").await["total"], 3, "the total is before paging");
}

#[tokio::test]
async fn a_search_narrows_the_page_before_it_is_cut_and_a_blank_search_is_none() {
    let r = two_projects().await;
    let page = |query: &'static str| {
        let r = &r;
        async move { r.call("GET", &format!("/api/projects/{P}/archive{query}"), "").await.1 }
    };
    let by_role = page("?q=manager").await;
    assert_eq!((ids(&by_role), &by_role["total"]), (vec!["a2"], &json!(1)));
    assert_eq!(ids(&page("?q=BUILD").await).len(), 3, "by agent name, case-insensitively");
    assert_eq!(ids(&page("?q=a1").await), ["a1"], "by id");
    assert_eq!(ids(&page("?q=alpha").await), Vec::<&str>::new(), "the project name is searched only on the cross-project page");
    assert_eq!(ids(&page("?q=%25").await), Vec::<&str>::new(), "a percent sign is a literal, not a wildcard");
    assert_eq!(ids(&page("?q=%20%20").await).len(), 3, "a blank search is no search");
    let cut = page("?q=worker&limit=1").await;
    assert_eq!((ids(&cut), &cut["total"]), (vec!["a3"], &json!(2)), "the search reaches the whole set, not the cut page");
}

#[tokio::test]
async fn the_cross_project_archive_filters_by_a_known_role_ignores_an_unknown_one_and_searches_project_names() {
    let r = two_projects().await;
    snapshot(&r, P, "a1");
    snapshot(&r, Q, "b1");
    let all = |query: &'static str| {
        let r = &r;
        async move { r.call("GET", &format!("/api/archived-sessions{query}"), "").await.1 }
    };
    let every = all("").await;
    assert_eq!((ids(&every), &every["total"], &every["limit"]), (vec!["b1", "a3", "a2", "a1"], &json!(4), &json!(100)));
    let snaps: Vec<(&str, bool)> =
        every["items"].as_array().unwrap().iter().map(|s| (s["id"].as_str().unwrap(), s["snapshotExists"].as_bool().unwrap())).collect();
    assert_eq!(snaps, [("b1", true), ("a3", false), ("a2", false), ("a1", true)], "each project's own directory is read once");
    let managers = all("?role=manager").await;
    assert_eq!((ids(&managers), &managers["total"]), (vec!["a2"], &json!(1)));
    assert_eq!(ids(&all("?role=worker&limit=2").await), ["b1", "a3"], "the role applies before the cut");
    for ignored in ["?role=nonsense", "?role=", "?role=manager&role=worker"] {
        assert_eq!(ids(&all(ignored).await).len(), 4, "{ignored} is unfiltered");
    }
    assert_eq!(ids(&all("?q=beta").await), ["b1"], "the cross-project search reads the project name");
    assert_eq!(ids(&all("?q=checker").await), ["b1"], "and the agent name");
}

#[test]
fn a_snapshot_id_is_one_normal_path_component_and_nothing_else() {
    use super::snapshots::single_segment;
    for refused in ["", ".", "..", "/abs", "a/b", "a/", "a/.", "../x", "a\0b"] {
        assert!(!single_segment(refused), "{refused:?}");
    }
    assert!(single_segment("0f8fad5b-d9cb-469f-a165-70867728950e") && single_segment("a..b") && single_segment("x.jsonl"));
}

#[cfg(windows)]
#[test]
fn on_windows_a_drive_prefixed_snapshot_id_is_refused_because_join_would_replace_the_root() {
    use super::snapshots::single_segment;
    for refused in ["C:", "C:foo", "D:foo", "\\\\server\\share", "\\abs", "a\\b"] {
        assert!(!single_segment(refused), "{refused:?}");
    }
}

/// The separator case: `../escape` resolves INSIDE the archives root (to `<root>/escape.jsonl`), where the reference finds the file and answers
/// `true`. This build refuses every id that is not one component, so it answers `false`: stricter, deliberately (cutover-notes, d666500e).
#[tokio::test]
async fn a_session_id_with_a_separator_has_no_snapshot_even_when_its_path_stays_inside_the_root() {
    let r = two_projects().await;
    plant(
        &r,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role, archived_at) \
             VALUES ('../escape', '{P}', 'agent-{P}', '/c', 't', 't', 'exited', 'worker', '2026-01-01T00:00:07.000Z');"
        ),
    )
    .await;
    std::fs::create_dir_all(r.state.projects.dirs.archives.join(P)).unwrap();
    std::fs::write(r.state.projects.dirs.archives.join("escape.jsonl"), b"{}\n").unwrap();
    let (_, row) = r.call("GET", "/api/archived-sessions/..%2Fescape", "").await;
    assert_eq!((row["id"].as_str(), row["snapshotExists"].as_bool()), (Some("../escape"), Some(false)), "{row}");
    let (_, page) = r.call("GET", &format!("/api/projects/{P}/archive?q=escape"), "").await;
    assert_eq!(page["items"][0]["snapshotExists"], false);
}

#[tokio::test]
async fn a_snapshot_directory_linked_out_of_the_root_does_not_count_for_the_single_read() {
    let r = two_projects().await;
    let outside = scratch("archive-link");
    std::fs::write(outside.0.join("a1.jsonl"), b"{}\n").unwrap();
    std::fs::create_dir_all(&r.state.projects.dirs.archives).unwrap();
    if !link_dir(&outside.0, &r.state.projects.dirs.archives.join(P)) {
        return skip("this account cannot make a directory link");
    }
    let (_, row) = r.call("GET", "/api/archived-sessions/a1", "").await;
    assert_eq!(row["snapshotExists"], false, "the file resolves outside the archives root");
}

/// Node's `realpathSync` and `existsSync` of `<archives>/proj./s1.jsonl` are ENOENT and its writes create a directory of that exact name
/// (judge/runs/f120b18f/node-measurement.txt). Win32 would open `proj`, so a snapshot would be read from or written into another project's directory. The
/// premises are asserted on `std::fs`: a dot is stripped from any segment, a space only from the final one of a path the API opens directly (`read_dir` opens `<dir>\*`, so it strips none), and the project directory is never the final one.
#[cfg(windows)]
#[test]
fn a_project_id_ending_in_a_dot_or_space_has_no_snapshot_though_win32_would_open_the_stripped_directory() {
    use super::snapshots::{confined_path, exists, ids};
    let s = scratch("archive-alias");
    let root = s.0.join("archives");
    std::fs::create_dir_all(root.join("proj")).unwrap();
    std::fs::write(root.join("proj").join("s1.jsonl"), b"{}\n").unwrap();
    assert!(exists(&root, "proj", "s1"), "the plain spelling has its snapshot");
    assert_eq!(ids(&root, "proj").len(), 1, "and lists it");
    assert!(std::fs::metadata(root.join("proj.").join("s1.jsonl")).is_ok(), "premise: std opens `proj./s1.jsonl` as `proj/s1.jsonl`");
    assert!(std::fs::read_dir(root.join("proj.")).is_ok(), "premise: std lists `proj.` as `proj`");
    assert!(confined_path(&root, "proj.", "s1").is_none(), "refused: a project id ending in a dot has no path");
    assert!(!exists(&root, "proj.", "s1"), "refused: no snapshot is found through it");
    assert!(ids(&root, "proj.").is_empty(), "refused: nothing is listed through it");
    assert!(std::fs::metadata(root.join("proj ").join("s1.jsonl")).is_err(), "premise: an intermediate trailing space is not stripped");
    assert!(!exists(&root, "proj ", "s1"), "parity with Node: a project id ending in a space is found by neither");
    assert!(std::fs::read_dir(root.join("proj ")).is_err(), "premise: read_dir looks up `<dir>\\*`, so a trailing space is not stripped");
    assert!(ids(&root, "proj ").is_empty(), "parity with Node: a project id ending in a space lists nothing in either");
    assert!(
        confined_path(&root, "proj ", "s1").is_none(),
        "consistent refusal: the file path has the space as an intermediate segment, which std opens in neither"
    );
}

#[cfg(unix)]
#[test]
fn a_project_id_ending_in_a_dot_or_space_is_an_ordinary_name_off_windows() {
    use super::snapshots::{confined_path, exists};
    let s = scratch("archive-ordinary");
    let root = s.0.join("archives");
    for project in ["proj.", "proj "] {
        std::fs::create_dir_all(root.join(project)).unwrap();
        std::fs::write(root.join(project).join("s1.jsonl"), b"{}\n").unwrap();
        assert!(exists(&root, project, "s1"), "{project:?}");
        assert!(confined_path(&root, project, "s2").is_some(), "{project:?}");
    }
}

#[tokio::test]
async fn the_archive_reads_are_open_to_loopback_without_the_secret() {
    let r = two_projects().await;
    for path in ["/api/archived-sessions", "/api/archived-sessions/a1", &format!("/api/projects/{P}/archive")] {
        let (status, _, _) = crate::fixture::send_full(&r.router, "GET", path, &[], "", Some(crate::fixture::LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK, "{path}");
    }
}
