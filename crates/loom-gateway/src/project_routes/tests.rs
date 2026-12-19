use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{rig, rig_with, Rig, LOOPBACK};
use crate::project_dirs::GateProbe;

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const Q: &str = "1f8fad5b-d9cb-469f-a165-70867728950e";
const NOT_FOUND: &str = "project not found";

/// A project with a work directory, an archives directory, one agent and sessions in the given process states.
async fn seeded(r: &Rig, id: &str, name: &str, sessions: &[(&str, &str)]) {
    r.add_project(id, name, "").await;
    for dir in [&r.state.projects.dirs.work, &r.state.projects.dirs.archives] {
        std::fs::create_dir_all(dir.join(id)).unwrap();
        std::fs::write(dir.join(id).join("f.bin"), b"12345").unwrap();
    }
    let agent = format!("agent-{id}");
    let mut sql = format!("INSERT INTO agents (id, project_id, name) VALUES ('{agent}', '{id}', 'a');");
    for (sid, state) in sessions {
        sql += &format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES ('{sid}', '{id}', '{agent}', '/c', 't', 't', '{state}');"
        );
    }
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
}

async fn count(r: &Rig, sql: &'static str) -> i64 {
    r.state.store.call(move |c| Ok(c.query_row(sql, [], |row| row.get::<_, i64>(0))?)).await.unwrap()
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn project_ids(list: &Value) -> Vec<&str> {
    list.as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn the_lists_hold_live_and_archived_projects_apart_and_mask_the_delivered_secrets() {
    let r = rig().await;
    r.add_project(P, "alive", "").await;
    r.add_project(Q, "gone", "").await;
    r.sql("UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z' WHERE id = '1f8fad5b-d9cb-469f-a165-70867728950e'").await;
    r.sql(r#"UPDATE projects SET config_json = '{"sessionEnv":{"API_TOKEN":"hunter2-plaintext"}}' WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'"#).await;
    let (status, live) = r.call("GET", "/api/projects", "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(project_ids(&live).contains(&P) && !project_ids(&live).contains(&Q), "{live}");
    let (_, archived) = r.call("GET", "/api/projects/archived", "").await;
    assert_eq!(project_ids(&archived), [Q]);
    assert_eq!(archived[0]["archivedAt"], "2026-02-02T00:00:00.000Z");
    let text = live.to_string();
    assert!(!text.contains("hunter2-plaintext"), "the list must not carry a delivered secret: {text}");
    let mine = live.as_array().unwrap().iter().find(|p| p["id"] == P).unwrap();
    assert!(mine["config"]["sessionEnv"]["API_TOKEN"].is_string(), "the key stays, only the value is masked: {mine}");
}

#[tokio::test]
async fn archiving_keeps_every_row_and_the_work_directory_and_reports_its_size() {
    let r = rig().await;
    seeded(&r, P, "p", &[("s1", "exited")]).await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!((status, &body), (StatusCode::OK, &json!({ "ok": true, "workDir": { "bytes": 5, "truncated": false } })));
    assert!(r.state.projects.dirs.work.join(P).join("f.bin").exists(), "a soft archive keeps the work directory");
    assert!(r.state.projects.dirs.archives.join(P).exists());
    assert_eq!(count(&r, "SELECT count(*) FROM sessions WHERE project_id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    let (_, archived) = r.call("GET", "/api/projects/archived", "").await;
    assert_eq!(project_ids(&archived), [P]);
    let (status, again) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!((status, again["ok"].as_bool()), (StatusCode::OK, Some(true)), "archiving twice is allowed");
}

#[tokio::test]
async fn archiving_is_refused_for_an_unknown_reserved_or_running_project() {
    let r = rig().await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, NOT_FOUND));
    seeded(&r, P, "p", &[("s1", "live"), ("s2", "starting"), ("s3", "exited")]).await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot archive a project with live sessions — stop the fleet first (2 still live)")
    );
    r.sql("UPDATE projects SET reserved = 1").await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot archive a reserved/system project (your platform home board)"),
        "reserved is answered before the live count"
    );
    assert_eq!(
        count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e' AND archived_at IS NOT NULL").await,
        0
    );
}

#[tokio::test]
async fn restoring_clears_the_stamp_and_answers_the_masked_project() {
    let r = rig().await;
    let (status, body) = r.call("POST", &format!("/api/projects/{P}/restore"), "").await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, NOT_FOUND));
    r.add_project(P, "p", "").await;
    r.sql("UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z'").await;
    let (status, body) = r.call("POST", &format!("/api/projects/{P}/restore"), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((body["id"].as_str(), &body["archivedAt"]), (Some(P), &Value::Null));
    let (_, live) = r.call("GET", "/api/projects", "").await;
    assert!(project_ids(&live).contains(&P));
}

/// A project that answers "no gate" until it has been asked `after` times, then "busy": a gate that starts mid-request.
struct GateAfter {
    asked: AtomicUsize,
    after: usize,
}

impl GateProbe for GateAfter {
    fn busy(&self, _: &str) -> bool {
        self.asked.fetch_add(1, Ordering::SeqCst) >= self.after
    }
}

async fn with_gate(after: usize) -> Rig {
    rig_with(move |s| s.projects.gates = Arc::new(GateAfter { asked: AtomicUsize::new(0), after })).await
}

#[tokio::test]
async fn a_permanent_delete_is_refused_in_the_route_order_before_any_snapshot() {
    let r = with_gate(0).await;
    let path = format!("/api/projects/{P}/permanent");
    let (status, body) = r.call("DELETE", &path, "").await;
    assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, NOT_FOUND));
    seeded(&r, P, "p", &[("s1", "live")]).await;
    let (status, body) = r.call("DELETE", &path, "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot delete a project with live sessions — stop the fleet first (1 still live)"),
        "live is answered before the gate"
    );
    r.sql("UPDATE sessions SET process_state = 'exited'").await;
    let (status, body) = r.call("DELETE", &path, "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot delete a project with a gate still running or queued for it — wait for it to settle first")
    );
    r.sql("UPDATE projects SET reserved = 1").await;
    let (status, body) = r.call("DELETE", &path, "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot delete a reserved/system project (your platform home board)"),
        "reserved is answered first"
    );
    assert!(!r.state.projects.dirs.pre_purge.exists(), "no refusal takes a snapshot");
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
}

fn snapshots(r: &Rig) -> usize {
    std::fs::read_dir(&r.state.projects.dirs.pre_purge).map(|d| d.count()).unwrap_or(0)
}

#[tokio::test]
async fn a_permanent_delete_snapshots_first_then_removes_every_row_and_both_directories_of_that_project_only() {
    let r = rig().await;
    seeded(&r, P, "p", &[("s1", "exited"), ("s2", "exited")]).await;
    seeded(&r, Q, "q", &[("t1", "exited")]).await;
    let mut feed = r.state.fleet.connect().expect("a fleet slot");
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["ok"], &body["deleted"]), (&json!(true), &json!({ "project": P, "agents": true, "sessions": 2 })));
    let backup = std::path::PathBuf::from(body["backup"].as_str().unwrap());
    assert!(backup.starts_with(&r.state.projects.dirs.pre_purge) && backup.is_file(), "{backup:?}");
    assert_eq!(snapshots(&r), 1);
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 0);
    assert_eq!(count(&r, "SELECT count(*) FROM sessions WHERE project_id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 0);
    assert_eq!(count(&r, "SELECT count(*) FROM agents WHERE project_id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 0);
    assert!(!r.state.projects.dirs.work.join(P).exists() && !r.state.projects.dirs.archives.join(P).exists());
    assert!(r.state.projects.dirs.work.join(Q).join("f.bin").exists(), "another project's work directory stays");
    assert!(r.state.projects.dirs.archives.join(Q).join("f.bin").exists(), "another project's archives stay");
    assert_eq!(count(&r, "SELECT count(*) FROM sessions WHERE project_id = '1f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    let mut gone = Vec::new();
    while let Ok(frame) = feed.frames.try_recv() {
        let v: Value = serde_json::from_str(&frame).unwrap();
        if v["t"] == "session:remove" {
            gone.push(v["id"].as_str().unwrap().to_owned());
        }
    }
    gone.sort();
    assert_eq!(gone, ["s1", "s2"], "the viewport is told each session left");
}

/// A rig whose work root is spelled `<home>/gone/../work`: `gone` does not exist, so a POSIX host cannot walk the spelling at all, and it folds to
/// `<home>/work`, the directory TS (`path.join`) and the session env name.
async fn dotdot_rig() -> (Rig, PathBuf) {
    let r = rig_with(|s| {
        let home = s.projects.dirs.home.clone();
        s.projects.dirs.work = home.join("gone").join("..").join("work");
    })
    .await;
    let folded = r.state.projects.dirs.home.join("work").join(P);
    std::fs::create_dir_all(&folded).unwrap();
    std::fs::write(folded.join("f.bin"), b"12345").unwrap();
    r.add_project(P, "p", "").await;
    (r, folded)
}

#[tokio::test]
async fn a_permanent_delete_removes_the_folded_work_directory_of_a_dotdot_work_root() {
    let (r, folded) = dotdot_rig().await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!folded.exists(), "the work directory the daemon made is the one removed");
}

#[tokio::test]
async fn an_archive_reports_the_bytes_of_the_folded_work_directory_of_a_dotdot_work_root() {
    let (r, folded) = dotdot_rig().await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}"), "").await;
    assert_eq!((status, &body), (StatusCode::OK, &json!({ "ok": true, "workDir": { "bytes": 5, "truncated": false } })));
    assert!(folded.join("f.bin").exists());
}

/// `<home>/link` points into `<home>/target/deep`, so the OS reads `link/..` as `<home>/target`, whose `work/<project>` is another project's
/// directory as far as this delete is concerned; the fold reads it as `<home>`, the one the daemon made.
#[cfg(unix)]
#[tokio::test]
async fn a_permanent_delete_never_reaches_the_sibling_a_symlink_before_dotdot_leads_the_os_to() {
    let r = rig_with(|s| {
        let home = s.projects.dirs.home.clone();
        s.projects.dirs.work = home.join("link").join("..").join("work");
    })
    .await;
    let home = r.state.projects.dirs.home.clone();
    let (made, walked) = (home.join("work").join(P), home.join("target").join("work").join(P));
    std::fs::create_dir_all(home.join("target").join("deep")).unwrap();
    for dir in [&made, &walked] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("f.bin"), b"12345").unwrap();
    }
    assert!(crate::fixture::link_dir(&home.join("target").join("deep"), &home.join("link")));
    r.add_project(P, "p", "").await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!made.exists(), "the folded directory is removed");
    assert!(walked.join("f.bin").exists(), "the directory the link's parent holds is left alone");
}

#[tokio::test]
async fn a_snapshot_that_cannot_be_taken_refuses_the_delete_and_deletes_nothing() {
    let r = rig().await;
    seeded(&r, P, "p", &[]).await;
    std::fs::create_dir_all(r.state.projects.dirs.pre_purge.parent().unwrap()).unwrap();
    std::fs::write(&r.state.projects.dirs.pre_purge, b"a file where the directory must go").unwrap();
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::INTERNAL_SERVER_ERROR, "could not take the pre-delete database backup — nothing was deleted")
    );
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    assert!(r.state.projects.dirs.work.join(P).exists());
}

/// A test-only home guard that refuses every assertion with the runtime wording of the boot's guard; the real guard's refusals are pinned in the `loom` crate.
struct RefusingHome;

impl loom_store::HomeAssert for RefusingHome {
    fn claim(&self) -> Option<loom_store::HomeClaim> {
        Some(Box::new(()))
    }

    fn assert(&self, stage: &'static str) -> Result<(), loom_store::GuardRefused> {
        Err(loom_store::GuardRefused(format!("[run] REFUSING to write under LOOM_HOME (h): moved (before: {stage})").into()))
    }

    fn assert_opened(&self, stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
        self.assert(stage)
    }
}

#[tokio::test]
async fn a_pre_delete_backup_the_home_guard_refuses_refuses_the_delete_and_deletes_nothing() {
    let r = rig_with(|s| s.home = Arc::new(RefusingHome)).await;
    seeded(&r, P, "p", &[]).await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(
        (status, error(&body)),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "the pre-delete database backup was refused: [run] REFUSING to write under LOOM_HOME (h): moved (before: the backup) — nothing was deleted"
        )
    );
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    assert!(r.state.projects.dirs.work.join(P).exists() && r.state.projects.dirs.archives.join(P).exists());
    assert!(!r.state.projects.dirs.pre_purge.exists(), "a refused backup made its directory");
}

#[tokio::test]
async fn a_gate_that_starts_during_the_snapshot_refuses_with_a_409_and_keeps_the_snapshot() {
    let r = with_gate(1).await;
    seeded(&r, P, "p", &[]).await;
    let (status, body) = r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let text = error(&body);
    assert!(text.starts_with("cannot delete a project with a gate still running or queued for it — wait for it to settle first (the project changed while the backup was being taken — nothing was deleted; the backup was kept at "), "{text}");
    assert_eq!(snapshots(&r), 1, "the snapshot stays");
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    assert!(r.state.projects.dirs.work.join(P).exists());
}

#[tokio::test]
async fn the_purge_preview_lists_the_fifteen_kinds_for_an_archived_project_only() {
    let r = with_gate(usize::MAX).await;
    seeded(&r, P, "p", &[("s1", "exited")]).await;
    let path = format!("/api/projects/{P}/purge-preview");
    let (status, body) = r.call("GET", &path, "").await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "only an ARCHIVED project can be purged — archive it first"));
    r.sql("UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z'").await;
    let (status, body) = r.call("GET", &path, "").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], json!({ "id": P, "name": "p" }));
    assert_eq!(body["backupDir"], r.state.projects.dirs.pre_purge.to_string_lossy().as_ref());
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 15);
    assert_eq!(items[0], json!({ "kind": "agents", "count": 1 }));
    assert_eq!(items[1], json!({ "kind": "sessions", "count": 1 }));
    assert_eq!(items[14]["kind"], "project links");
    assert!(!r.state.projects.dirs.pre_purge.exists(), "a preview takes no snapshot");
    let (status, _, _) = crate::fixture::send_full(&r.router, "GET", &path, &[], "", Some(LOOPBACK)).await;
    assert_eq!(status, StatusCode::OK, "the preview is a Public read");
    let (status, _) = r.call("GET", &format!("/api/projects/{Q}/purge-preview"), "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_purge_needs_an_archived_idle_project_and_the_exact_name() {
    let r = rig().await;
    seeded(&r, P, "My Project", &[("s1", "live")]).await;
    let path = format!("/api/projects/{P}/purge");
    let ask = |name: &'static str| format!(r#"{{"confirmName":"{name}"}}"#);
    let (status, body) = r.call("POST", &path, &ask("My Project")).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "only an ARCHIVED project can be purged — archive it first"));
    r.sql("UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z'").await;
    let (status, body) = r.call("POST", &path, &ask("My Project")).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot purge a project with live sessions — stop the fleet first (1 still live)")
    );
    r.sql("UPDATE sessions SET process_state = 'exited'").await;
    for wrong in [
        r#"{"confirmName":"my project"}"#,
        r#"{"confirmName":"My Project "}"#,
        r#"{"confirmName":5}"#,
        r#"{"confirmName":null}"#,
        r#"{}"#,
        "",
    ] {
        let (status, body) = r.call("POST", &path, wrong).await;
        assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "confirmName must equal the project name exactly"), "{wrong:?}");
    }
    r.sql("UPDATE projects SET reserved = 1").await;
    let (status, body) = r.call("POST", &path, &ask("My Project")).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, "cannot purge a reserved/system project (your platform home board)"));
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 1);
    assert!(!r.state.projects.dirs.pre_purge.exists(), "no refusal takes a snapshot");
}

#[tokio::test]
async fn a_purge_removes_the_project_and_reports_what_the_preview_counted() {
    let r = rig().await;
    seeded(&r, P, "p", &[("s1", "exited")]).await;
    seeded(&r, Q, "q", &[]).await;
    r.sql("UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z' WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await;
    let (_, preview) = r.call("GET", &format!("/api/projects/{P}/purge-preview"), "").await;
    let (status, body) = r.call("POST", &format!("/api/projects/{P}/purge"), r#"{"confirmName":"p"}"#).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
    assert_eq!(body["removed"], json!({ "project": P, "sessions": 1, "items": preview["items"] }));
    assert!(std::path::Path::new(body["backup"].as_str().unwrap()).is_file());
    assert_eq!(count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'").await, 0);
    assert_eq!(
        count(&r, "SELECT count(*) FROM projects WHERE id = '1f8fad5b-d9cb-469f-a165-70867728950e'").await,
        1,
        "the other project stays"
    );
    assert!(!r.state.projects.dirs.work.join(P).exists() && !r.state.projects.dirs.archives.join(P).exists());
    assert!(r.state.projects.dirs.work.join(Q).exists());
}

#[tokio::test]
async fn every_write_is_human_only_and_the_preview_needs_no_secret_on_loopback() {
    let r = rig().await;
    r.add_project(P, "p", "").await;
    for (method, path) in [
        ("DELETE", format!("/api/projects/{P}")),
        ("POST", format!("/api/projects/{P}/restore")),
        ("DELETE", format!("/api/projects/{P}/permanent")),
        ("POST", format!("/api/projects/{P}/purge")),
    ] {
        let (status, _, _) =
            crate::fixture::send_full(&r.router, method, &path, &[("authorization", &r.bearer)], "", Some("10.0.0.7:5000")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
        let (status, _, _) = crate::fixture::send_full(&r.router, method, &path, &[], "", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path} with no credential");
    }
    assert_eq!(
        count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e' AND archived_at IS NULL").await,
        1,
        "nothing was archived"
    );
    let (status, _, _) = crate::fixture::send_full(&r.router, "GET", "/api/projects", &[], "", Some(LOOPBACK)).await;
    assert_eq!(status, StatusCode::OK, "a list is a Public read");
}

#[tokio::test]
async fn a_body_the_reference_refuses_is_refused_before_archive_restore_or_a_permanent_delete_acts() {
    let r = rig().await;
    seeded(&r, P, "p", &[]).await;
    for id in [P, Q] {
        r.refuses_a_bad_body("DELETE", &format!("/api/projects/{id}")).await;
        r.refuses_a_bad_body("POST", &format!("/api/projects/{id}/restore")).await;
        r.refuses_a_bad_body("DELETE", &format!("/api/projects/{id}/permanent")).await;
    }
    assert_eq!(
        count(&r, "SELECT count(*) FROM projects WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e' AND archived_at IS NULL").await,
        1
    );
    assert_eq!(snapshots(&r), 0, "no snapshot was taken, so nothing was deleted");
    assert!(r.state.projects.dirs.work.join(P).join("f.bin").exists());
}

#[tokio::test]
async fn a_delete_that_removed_a_question_tells_the_viewport_and_one_that_removed_none_does_not() {
    let r = rig().await;
    seeded(&r, P, "p", &[("s1", "exited")]).await;
    seeded(&r, Q, "q", &[("t1", "exited")]).await;
    r.state
        .store
        .call(|c| Ok(c.execute_batch("INSERT INTO questions (id, session_id, project_id, title, created_at) VALUES ('q1', 's1', '0f8fad5b-d9cb-469f-a165-70867728950e', 'q', 't');")?))
        .await
        .unwrap();
    let mut feed = r.state.fleet.connect().expect("a fleet slot");
    let frames = |feed: &mut crate::fleet::Connection| {
        let mut seen = Vec::new();
        while let Ok(frame) = feed.frames.try_recv() {
            seen.push(serde_json::from_str::<Value>(&frame).unwrap()["t"].as_str().unwrap_or_default().to_owned());
        }
        seen
    };
    assert_eq!(r.call("DELETE", &format!("/api/projects/{Q}/permanent"), "").await.0, StatusCode::OK);
    assert!(!frames(&mut feed).contains(&"questions".to_owned()), "no question left with it");
    assert_eq!(r.call("DELETE", &format!("/api/projects/{P}/permanent"), "").await.0, StatusCode::OK);
    assert!(frames(&mut feed).contains(&"questions".to_owned()), "the viewport reloads its questions");
}
