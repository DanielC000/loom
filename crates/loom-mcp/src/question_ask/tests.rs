use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use loom_store::{EventInput, Store};

use super::*;

struct World {
    store: Store,
    dir: PathBuf,
    session: String,
    project: String,
    child_task: String,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn world() -> World {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("loom-mcp-ask-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let slice = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice");
    std::fs::copy(slice.join("loom.db"), dir.join("loom.db")).unwrap();
    let ids: Value = serde_json::from_str(&std::fs::read_to_string(slice.join("ids.json")).unwrap()).unwrap();
    let text = |key: &str| ids[key].as_str().unwrap().to_owned();
    let w = World {
        store: Store::boot(&dir).await.unwrap(),
        dir,
        session: text("alphaSessionId"),
        project: text("alphaProjectId"),
        child_task: text("childTaskId"),
    };
    w.exec("DELETE FROM questions; DELETE FROM orchestration_events WHERE kind = 'question_asked';").await;
    w
}

impl World {
    async fn try_ask_as(&self, role: SessionRole, arguments: Value) -> Result<Value, McpError> {
        let who = McpCaller::checked(&self.session, &self.project, Some(role));
        let Value::Object(map) = arguments else { panic!("arguments must be an object") };
        match question_ask(&self.store, &EnvLayer::default(), &who, Some(map)).await? {
            ToolOutput::Text(text) => Ok(serde_json::from_str(&text).unwrap()),
            ToolOutput::Error(text) => panic!("a tool error: {text}"),
        }
    }

    async fn ask(&self, arguments: Value) -> Value {
        self.try_ask_as(SessionRole::Manager, arguments).await.unwrap()
    }

    async fn exec(&self, sql: &str) {
        let sql = sql.to_owned();
        self.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    }

    async fn rows(&self, sql: &str) -> Vec<Vec<Option<String>>> {
        let sql = sql.to_owned();
        self.store
            .call(move |c| {
                let mut stmt = c.prepare(&sql)?;
                let width = stmt.column_count();
                let rows = stmt
                    .query_map([], |r| (0..width).map(|i| r.get::<_, Option<String>>(i)).collect::<Result<Vec<_>, _>>())?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .unwrap()
    }

    async fn question(&self, id: &str) -> Vec<Option<String>> {
        self.rows(&format!(
            "SELECT state, type, title, body, options_json, recommendation, task_id, permission_action, permission_scope, credential_env_var, provision_target, fulfillment_target, answered_at, created_at, cancelled_by FROM questions WHERE id = '{id}'"
        ))
        .await
        .remove(0)
    }

    async fn question_count(&self) -> usize {
        self.rows("SELECT id FROM questions").await.len()
    }

    fn recycle_sql(&self) -> String {
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role, recycled_from)
             SELECT 'successor-1', project_id, agent_id, cwd, 't', 't', 'live', 'manager', id FROM sessions WHERE id = '{}';",
            self.session
        )
    }

    /// A recycle successor of the session, not yet ready.
    async fn recycle(&self) {
        self.exec(&self.recycle_sql()).await;
    }

    async fn fleet_alert(&self, detail: Value) {
        let event = EventInput {
            manager_session_id: self.session.clone(),
            kind: "recycle_fleet_unresolved".to_owned(),
            detail,
            worker_session_id: None,
            task_id: None,
        };
        self.store.event_append(event).await.unwrap();
    }

    async fn unresolved_alert(&self) {
        self.fleet_alert(json!({ "deadSuccessorId": "successor-1", "oldStillLive": true, "reason": "timeout", "halted": false })).await;
    }
}

fn id_of(out: &Value) -> String {
    out["questionId"].as_str().unwrap_or_else(|| panic!("no questionId in {out}")).to_owned()
}

#[tokio::test]
async fn a_decision_is_filed_pending_with_its_options_and_answers_only_the_id() {
    let w = world().await;
    let out = w.ask(json!({ "title": "Pick one", "body": "which?", "options": ["a", "b"], "recommendation": "a" })).await;
    assert_eq!(out.as_object().unwrap().keys().collect::<Vec<_>>(), ["questionId"]);
    let row = w.question(&id_of(&out)).await;
    assert_eq!(
        row[..8],
        [
            Some("pending".into()),
            Some("decision".into()),
            Some("Pick one".into()),
            Some("which?".into()),
            Some(r#"["a","b"]"#.into()),
            Some("a".into()),
            None,
            None
        ]
    );
    assert_eq!(row[12], None, "answered_at");
}

#[tokio::test]
async fn the_event_carries_the_question_and_the_project_the_reference_stamps() {
    let w = world().await;
    let id = id_of(&w.ask(json!({ "title": "T", "body": "b" })).await);
    let events = w.rows("SELECT manager_session_id, detail_json FROM orchestration_events WHERE kind = 'question_asked'").await;
    let expected = format!(r#"{{"questionId":"{id}","title":"T","type":"decision","projectId":"{}"}}"#, w.project);
    assert_eq!(events, [vec![Some(w.session.clone()), Some(expected)]]);
}

#[tokio::test]
async fn filing_a_request_clears_the_open_owner_message_episode() {
    let w = world().await;
    w.store.session_record_pending_owner_message(w.session.clone(), "hello".into(), "2026-01-01T00:00:00.000Z".into()).await.unwrap();
    assert!(w.store.session_pending_owner_message(w.session.clone()).await.unwrap().is_some(), "armed");
    w.ask(json!({ "title": "T", "body": "b" })).await;
    assert!(w.store.session_pending_owner_message(w.session.clone()).await.unwrap().is_none());
}

#[tokio::test]
async fn a_body_is_required_the_detail_alias_fills_it_and_the_body_wins_when_both_are_given() {
    let w = world().await;
    assert_eq!(w.ask(json!({ "title": "T" })).await["error"], "body (or detail) is required");
    assert_eq!(w.question_count().await, 0);
    let aliased = id_of(&w.ask(json!({ "title": "T", "detail": "from detail" })).await);
    assert_eq!(w.question(&aliased).await[3].as_deref(), Some("from detail"));
    let both = id_of(&w.ask(json!({ "title": "T", "body": "", "detail": "d" })).await);
    assert_eq!(w.question(&both).await[3].as_deref(), Some(""), "an empty body is a body");
}

#[tokio::test]
async fn an_unknown_argument_or_type_is_a_schema_error_and_files_nothing() {
    let w = world().await;
    let unknown = w.try_ask_as(SessionRole::Manager, json!({ "title": "T", "body": "b", "bogus": 1 })).await;
    assert_eq!(unknown.map_err(|e| e.code.0), Err(-32602));
    let bad_type = w.try_ask_as(SessionRole::Manager, json!({ "title": "T", "body": "b", "type": "poll" })).await;
    assert_eq!(bad_type.map_err(|e| e.code.0), Err(-32602));
    assert_eq!(w.question_count().await, 0);
}

#[tokio::test]
async fn a_permission_needs_an_action_and_may_not_open_with_the_daemons_ssh_hold_prefix() {
    let w = world().await;
    let need = "type:\"permission\" requires a non-empty `action` describing what you want authorized";
    assert_eq!(w.ask(json!({ "title": "T", "body": "b", "type": "permission" })).await["error"], need);
    assert_eq!(w.ask(json!({ "title": "T", "body": "b", "type": "permission", "action": " \n " })).await["error"], need);
    let reserved = "this `action` text is reserved for the daemon's own ssh command holds — choose a different description";
    for action in ["ssh_exec connection=prod", "  SSH_EXEC Connection=prod"] {
        let out = w.ask(json!({ "title": "T", "body": "b", "type": "permission", "action": action })).await;
        assert_eq!(out["error"], reserved, "{action:?}");
    }
    assert_eq!(w.question_count().await, 0);
    let ok = w.ask(json!({ "title": "T", "body": "b", "type": "permission", "action": "deploy", "scope": "once", "expiresAt": "2027-01-01T00:00:00.000Z",
        "fulfillmentTarget": { "profileId": "p1", "key": "k", "expectedValue": null }, "options": ["x"] })).await;
    let row = w.question(&id_of(&ok)).await;
    assert_eq!(
        (row[0].as_deref(), row[4].as_deref(), row[7].as_deref(), row[8].as_deref()),
        (Some("pending"), None, Some("deploy"), Some("once"))
    );
    assert_eq!(row[11].as_deref(), Some(r#"{"profileId":"p1","key":"k","expectedValue":null}"#));
}

#[tokio::test]
async fn a_fulfillment_target_needs_a_profile_and_a_key() {
    let w = world().await;
    let out = w.ask(json!({ "title": "T", "body": "b", "type": "permission", "action": "x", "fulfillmentTarget": { "profileId": " ", "key": "k" } })).await;
    assert_eq!(out["error"], "fulfillmentTarget requires non-empty `profileId` and `key`");
}

#[tokio::test]
async fn a_notice_files_in_its_own_terminal_state_never_pending_or_answered() {
    let w = world().await;
    let out = w.ask(json!({ "title": "FYI", "body": "b", "type": "notice", "options": ["x"], "recommendation": "r" })).await;
    let row = w.question(&id_of(&out)).await;
    assert_eq!((row[0].as_deref(), row[4].clone(), row[5].clone()), (Some("notice"), None, None));
    assert_eq!(row[12], row[13], "answered_at is the creation time");
}

#[tokio::test]
async fn a_notice_that_also_passes_an_action_is_filed_with_the_advisory_and_other_types_get_none() {
    let w = world().await;
    let out = w.ask(json!({ "title": "FYI", "body": "b", "type": "notice", "action": "deploy it" })).await;
    assert_eq!(
        out["advisory"],
        "this was filed as type:\"notice\", which asks the owner for nothing and is dropped from question_pull — `action`/`fulfillmentTarget` were ignored. This notice stays as an FYI (a notice cannot be superseded or cancelled). If the owner must approve or do something, file a NEW ask with the right type: type:\"permission\" (action + optional fulfillmentTarget) or type:\"input\"/\"decision\"."
    );
    assert_eq!(out.as_object().unwrap().keys().collect::<Vec<_>>(), ["questionId", "advisory"]);
    assert!(w.ask(json!({ "title": "FYI", "body": "b", "type": "notice", "action": "  " })).await.get("advisory").is_none());
    assert!(w.ask(json!({ "title": "FYI", "body": "b", "type": "notice" })).await.get("advisory").is_none());
    assert!(w.ask(json!({ "title": "T", "body": "b", "action": "deploy it" })).await.get("advisory").is_none());
}

#[tokio::test]
async fn the_seventh_notice_in_an_hour_is_refused_and_the_sixth_is_not() {
    let w = world().await;
    for n in 1..=6 {
        let out = w.ask(json!({ "title": format!("n{n}"), "body": "b", "type": "notice" })).await;
        assert!(out["questionId"].is_string(), "notice {n} is under the cap: {out}");
    }
    let out = w.ask(json!({ "title": "n7", "body": "b", "type": "notice" })).await;
    assert_eq!(
        out,
        json!({ "error": "notice rate limit reached: 6 notice(s) per hour per agent lineage (you've already filed 6 in the last hour) — this is a human-tunable project setting, not something you can raise yourself. Consolidate repeated status updates into fewer, more meaningful notices instead of filing one per increment." })
    );
    assert_eq!(w.rows("SELECT id FROM questions WHERE type = 'notice'").await.len(), 6);
    assert!(w.ask(json!({ "title": "d", "body": "b" })).await["questionId"].is_string(), "only notices are capped");
}

#[tokio::test]
async fn a_notice_filed_before_the_hour_does_not_count() {
    let w = world().await;
    for n in 0..6 {
        let created = iso_from_millis(now_ms() - NOTICE_WINDOW_MS - 1000);
        w.exec(&format!(
            "INSERT INTO questions (id, session_id, project_id, type, title, state, created_at) VALUES ('old{n}', '{}', '{}', 'notice', 't', 'notice', '{created}');",
            w.session, w.project
        ))
        .await;
    }
    assert!(w.ask(json!({ "title": "n", "body": "b", "type": "notice" })).await["questionId"].is_string());
}

#[tokio::test]
async fn a_credential_stores_its_trimmed_variable_and_refuses_a_reserved_name() {
    let w = world().await;
    let ok = w.ask(json!({ "title": "key", "body": "b", "type": "credential", "envVar": "  MY_TOKEN " })).await;
    assert_eq!(w.question(&id_of(&ok)).await[9].as_deref(), Some("MY_TOKEN"));
    let out = w.ask(json!({ "title": "key", "body": "b", "type": "credential", "envVar": "PATH" })).await;
    let expected = format!(
        "envVar \"PATH\" is not a valid credential env-var name — it must match ^[A-Za-z_][A-Za-z0-9_]*$ and {} (load-bearing, host-launch, native/JS code-injection, billing/API-redirect, or network-interception names)",
        loom_keys::describe_reserved_env_var_names()
    );
    assert_eq!(out, json!({ "error": expected }));
    let ignored = w.ask(json!({ "title": "k", "body": "b", "type": "input", "envVar": "PATH" })).await;
    assert_eq!(w.question(&id_of(&ignored)).await[9], None, "a non-credential drops the variable, validated or not");
}

#[tokio::test]
async fn a_provision_target_is_kept_for_a_credential_validated_and_limited_to_the_manager_and_platform_roles() {
    let w = world().await;
    let target = json!({ "connection": { "name": "gh", "host": "api.github.com" }, "binding": { "profileId": "p1" } });
    let ok = w.ask(json!({ "title": "k", "body": "b", "type": "credential", "provisionTo": target })).await;
    assert_eq!(
        w.question(&id_of(&ok)).await[10].as_deref(),
        Some(r#"{"connection":{"name":"gh","host":"api.github.com"},"binding":{"profileId":"p1"}}"#)
    );
    let blank_host = json!({ "connection": { "name": "gh", "host": " " } });
    let out = w.ask(json!({ "title": "k", "body": "b", "type": "credential", "provisionTo": blank_host })).await;
    assert_eq!(out["error"], "provisionTo.connection requires non-empty `name` and `host`");
    let blank_profile = json!({ "connection": { "name": "gh", "host": "h" }, "binding": { "profileId": "" } });
    let out = w.ask(json!({ "title": "k", "body": "b", "type": "credential", "provisionTo": blank_profile })).await;
    assert_eq!(out["error"], "provisionTo.binding requires a non-empty `profileId`");
    let out =
        w.try_ask_as(SessionRole::Worker, json!({ "title": "k", "body": "b", "type": "credential", "provisionTo": target })).await.unwrap();
    assert_eq!(out["error"], "provisionTo (auto-provisioning) is restricted to manager/platform roles");
    let dropped = w.ask(json!({ "title": "k", "body": "b", "type": "input", "provisionTo": target })).await;
    assert_eq!(w.question(&id_of(&dropped)).await[10], None, "a non-credential drops the target");
}

#[tokio::test]
async fn a_task_id_resolves_to_the_full_id_by_prefix_and_an_unknown_one_is_refused() {
    let w = world().await;
    let full = w.ask(json!({ "title": "T", "body": "b", "taskId": w.child_task })).await;
    assert_eq!(w.question(&id_of(&full)).await[6].as_deref(), Some(w.child_task.as_str()));
    let prefix = w.ask(json!({ "title": "T", "body": "b", "taskId": &w.child_task[..8] })).await;
    assert_eq!(w.question(&id_of(&prefix)).await[6].as_deref(), Some(w.child_task.as_str()), "the resolved id is what is stored");
    let before = w.question_count().await;
    let out = w.ask(json!({ "title": "T", "body": "b", "taskId": "deadbeef" })).await;
    assert_eq!(
        out["error"],
        "taskId 'deadbeef' does not match any task on this project's board — pass a full task id, an unambiguous 8-char prefix, or omit taskId"
    );
    assert_eq!(w.question_count().await, before);
}

#[tokio::test]
async fn an_ask_with_attachments_is_refused_and_files_nothing_while_an_empty_list_is_no_attachments() {
    let w = world().await;
    let out = w.ask(json!({ "title": "T", "body": "b", "attachments": [{ "path": "/tmp/x.png", "label": "x" }] })).await;
    assert_eq!(
        out["error"],
        "attachments are not supported by this build yet — file the ask without `attachments` and name the files in the body"
    );
    assert_eq!(w.question_count().await, 0);
    assert!(w.ask(json!({ "title": "T", "body": "b", "attachments": [] })).await["questionId"].is_string());
}

async fn foreign_question(w: &World) {
    w.exec(&format!(
        "INSERT INTO agents (id, project_id, name) VALUES ('other-agent', '{p}', 'other');
         INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role) VALUES ('other-s', '{p}', 'other-agent', 'c', 't', 't', 'live', 'manager');
         INSERT INTO questions (id, session_id, project_id, title, created_at) VALUES ('foreign-q', 'other-s', '{p}', 'theirs', 't');",
        p = w.project
    ))
    .await;
}

#[tokio::test]
async fn a_superseded_ask_is_cancelled_with_a_reason_naming_the_new_one_and_the_result_says_so() {
    let w = world().await;
    let old = id_of(&w.ask(json!({ "title": "old", "body": "b" })).await);
    let out = w.ask(json!({ "title": "new", "body": "b", "supersedes": old })).await;
    let new = id_of(&out);
    assert_eq!(out["supersede"], json!({ "cancelled": true, "questionId": old }));
    assert_eq!(out.as_object().unwrap().keys().collect::<Vec<_>>(), ["questionId", "supersede"]);
    let cancelled = w.rows(&format!("SELECT state, cancelled_by, cancelled_reason FROM questions WHERE id = '{old}'")).await;
    assert_eq!(
        cancelled,
        [vec![Some("cancelled".into()), Some("agent".into()), Some(format!("superseded by a newer ask: \"new\" (question {new})"))]]
    );
    assert_eq!(w.question(&new).await[0].as_deref(), Some("pending"));
}

#[tokio::test]
async fn a_refused_supersede_is_reported_while_the_new_ask_is_still_filed_and_the_answer_is_kept() {
    let w = world().await;
    foreign_question(&w).await;
    let answered = id_of(&w.ask(json!({ "title": "a", "body": "b" })).await);
    w.exec(&format!("UPDATE questions SET state = 'answered' WHERE id = '{answered}'")).await;
    for (target, error) in [
        ("foreign-q", "you may only cancel a request asked by your own agent lineage — not another agent's"),
        ("nope", "question not found"),
        (
            answered.as_str(),
            "cannot cancel — this request was just answered; call question_pull to get the answer instead of discarding it",
        ),
    ] {
        let out = w.ask(json!({ "title": "new", "body": "b", "supersedes": target })).await;
        assert_eq!(out["supersede"], json!({ "error": error }), "{target}");
        assert_eq!(w.question(&id_of(&out)).await[0].as_deref(), Some("pending"), "the new ask is filed whatever happens");
    }
    assert_eq!(w.question(&answered).await[0].as_deref(), Some("answered"));
    assert!(w.ask(json!({ "title": "x", "body": "b", "supersedes": "" })).await.get("supersede").is_none(), "an empty id names nothing");
}

#[tokio::test]
async fn a_new_ask_that_cannot_be_filed_leaves_the_ask_it_would_replace_pending() {
    let w = world().await;
    let old = id_of(&w.ask(json!({ "title": "old", "body": "b" })).await);
    w.exec("CREATE TRIGGER refuse_boom BEFORE INSERT ON questions WHEN NEW.title = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END;").await;
    let out = w.try_ask_as(SessionRole::Manager, json!({ "title": "boom", "body": "b", "supersedes": old })).await;
    let shape = out.map_err(|e| e.code.0);
    assert_eq!(shape, Ok(json!({ "error": STORE_FAULT })), "an ordinary refusal, not a protocol error, and no cause text");
    assert_eq!(w.question(&old).await[0].as_deref(), Some("pending"), "insert first, cancel second: a failed insert loses nothing");
    assert_eq!(w.question_count().await, 1, "the failed ask filed nothing");
}

#[tokio::test]
async fn a_manager_with_a_recycle_successor_is_refused_with_the_retired_message_and_files_nothing() {
    let w = world().await;
    w.recycle().await;
    let out = w.ask(json!({ "title": "T", "body": "b" })).await;
    assert_eq!(out["error"], "you are being retired (recycled); your successor successor-1 owns the fleet");
    assert_eq!(w.question_count().await, 0);
}

/// Jobs a manager's plain ask runs before its insert: the unresolved-settle read, then the superseded read.
const READS_BEFORE_THE_INSERT: usize = 2;
/// The same for a caller in the unresolved-settle window (the superseded read is skipped) and for a notice's reads before its insert: the two
/// retirement reads, the session row, both config rows and the cap count.
const READS_IN_THE_WINDOW: usize = 1;
const READS_BEFORE_A_NOTICE_INSERT: usize = 6;

impl World {
    /// Runs the ask with the store thread held at the end of its `after_jobs`-th job and `statements` committed while it is held, then releases it. The
    /// statements' job is queued behind the hold and ahead of the ask's next job, so they land between the ask's early reads and its insert. An ask that
    /// finishes before the hold (its job count changed) panics, never hangs.
    async fn ask_with_commit_after(&self, arguments: Value, after_jobs: usize, statements: &str) -> Value {
        let seen = Arc::new(AtomicUsize::new(0));
        let (reached_tx, mut reached) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let released = std::sync::Mutex::new(released);
        self.store.set_job_hook(move || {
            if seen.fetch_add(1, Ordering::SeqCst) + 1 == after_jobs {
                let _ = reached_tx.send(());
                let _ = released.lock().map(|r| r.recv());
            }
        });
        let mut ask = std::pin::pin!(self.ask(arguments));
        tokio::select! { biased; out = &mut ask => panic!("the ask finished before the hold, its job count changed: {out}"), _ = reached.recv() => {} }
        let mut write = std::pin::pin!(self.exec(statements));
        tokio::select! { biased; _ = &mut write => unreachable!("the held DB thread cannot answer"), () = std::future::ready(()) => {} }
        release.send(()).unwrap();
        let (out, ()) = tokio::join!(ask, write);
        self.store.set_job_hook(|| {});
        out
    }
}

#[tokio::test]
async fn a_recycle_that_commits_between_the_early_read_and_the_insert_still_refuses_the_ask() {
    let w = world().await;
    let out = w.ask_with_commit_after(json!({ "title": "T", "body": "b" }), READS_BEFORE_THE_INSERT, &w.recycle_sql()).await;
    assert_eq!(out["error"], "you are being retired (recycled); your successor successor-1 owns the fleet");
    assert_eq!(w.question_count().await, 0, "the ask was not filed");
}

#[tokio::test]
async fn a_successor_that_reaches_ready_between_the_early_read_and_the_insert_closes_the_carve_out() {
    let w = world().await;
    w.recycle().await;
    w.unresolved_alert().await;
    let ready = "UPDATE sessions SET reached_ready_at = 't' WHERE id = 'successor-1'";
    let out = w.ask_with_commit_after(json!({ "title": "T", "body": "b" }), READS_IN_THE_WINDOW, ready).await;
    assert_eq!(out["error"], "you are being retired (recycled); your successor successor-1 owns the fleet", "no note, no row: {out}");
    assert_eq!(w.question_count().await, 0, "the ask was not filed");
}

#[tokio::test]
async fn a_notice_that_commits_between_the_early_cap_read_and_the_insert_holds_the_cap() {
    let w = world().await;
    let created = iso_from_millis(now_ms());
    let notice = |n: &str| {
        format!(
            "INSERT INTO questions (id, session_id, project_id, type, title, state, created_at) VALUES ('{n}', '{}', '{}', 'notice', 't', 'notice', '{created}');",
            w.session, w.project
        )
    };
    for n in 0..5 {
        w.exec(&notice(&format!("n{n}"))).await;
    }
    let out =
        w.ask_with_commit_after(json!({ "title": "n", "body": "b", "type": "notice" }), READS_BEFORE_A_NOTICE_INSERT, &notice("n5")).await;
    assert_eq!(
        out,
        json!({ "error": "notice rate limit reached: 6 notice(s) per hour per agent lineage (you've already filed 6 in the last hour) — this is a human-tunable project setting, not something you can raise yourself. Consolidate repeated status updates into fewer, more meaningful notices instead of filing one per increment." })
    );
    assert_eq!(w.rows("SELECT id FROM questions WHERE type = 'notice'").await.len(), 6, "the cap held");
}

#[tokio::test]
async fn a_predecessor_whose_successor_never_confirmed_start_may_ask_and_is_told_what_to_ask_for() {
    let w = world().await;
    w.recycle().await;
    w.unresolved_alert().await;
    let out = w.ask(json!({ "title": "stop it", "body": "b" })).await;
    assert_eq!(out["note"], unresolved_settle_escalation_hint("successor-1"));
    assert_eq!(out.as_object().unwrap().keys().collect::<Vec<_>>(), ["questionId", "note"]);
    assert_eq!(w.question(&id_of(&out)).await[0].as_deref(), Some("pending"));
}

#[tokio::test]
async fn the_carve_out_closes_for_a_halted_alert_a_ready_successor_and_another_successors_alert() {
    let w = world().await;
    w.recycle().await;
    let retired = "you are being retired (recycled); your successor successor-1 owns the fleet";
    w.fleet_alert(json!({ "deadSuccessorId": "successor-1", "reason": "timeout", "halted": true })).await;
    assert_eq!(w.ask(json!({ "title": "T", "body": "b" })).await["error"], retired, "a halted alert");
    w.fleet_alert(json!({ "deadSuccessorId": "someone-else", "reason": "timeout", "halted": false })).await;
    assert_eq!(w.ask(json!({ "title": "T", "body": "b" })).await["error"], retired, "another successor");
    w.unresolved_alert().await;
    assert!(w.ask(json!({ "title": "T", "body": "b" })).await["questionId"].is_string(), "the real window");
    w.exec("UPDATE sessions SET reached_ready_at = 't' WHERE id = 'successor-1'").await;
    assert_eq!(w.ask(json!({ "title": "T", "body": "b" })).await["error"], retired, "a ready successor, whatever the log says");
}

/// Every ask-time column but the clock: who filed it, where it routes, its project, its type payload and its state.
async fn full_row(w: &World, id: &str) -> Vec<Option<String>> {
    w.rows(&format!(
        "SELECT session_id, filed_by_session_id, project_id, type, title, body, options_json, recommendation, task_id, permission_action, \
         permission_scope, permission_expires_at, credential_env_var, provision_target, fulfillment_target, state, chosen_option, note, \
         cancelled_reason, consumed_at, CAST(answered_at IS created_at AS TEXT) FROM questions WHERE id = '{id}'"
    ))
    .await
    .remove(0)
}

/// The row `full_row` reads, every cell empty but the session, filer and project, the pending `0` and the listed `(column, value)` cells.
fn expected(w: &World, cells: &[(usize, &str)]) -> Vec<Option<String>> {
    let mut row: Vec<Option<String>> = vec![None; 21];
    row[0] = Some(w.session.clone());
    row[1] = Some(w.session.clone());
    row[2] = Some(w.project.clone());
    row[15] = Some("pending".into());
    row[20] = Some("0".into());
    for (column, value) in cells {
        row[*column] = Some((*value).to_owned());
    }
    row
}

#[tokio::test]
async fn each_type_files_its_whole_row_with_the_project_the_filer_and_the_payload_that_belongs_to_it() {
    let w = world().await;
    let args = json!({ "title": "D", "body": "db", "options": ["a", "b"], "recommendation": "a", "taskId": w.child_task });
    let decision = id_of(&w.ask(args).await);
    let task = w.child_task.as_str();
    let cells = [(3, "decision"), (4, "D"), (5, "db"), (6, r#"["a","b"]"#), (7, "a"), (8, task)];
    assert_eq!(full_row(&w, &decision).await, expected(&w, &cells));
    let input = id_of(&w.ask(json!({ "type": "input", "title": "I", "body": "ib" })).await);
    assert_eq!(full_row(&w, &input).await, expected(&w, &[(3, "input"), (4, "I"), (5, "ib")]));
    let permission = id_of(
        &w.ask(json!({ "type": "permission", "title": "P", "body": "pb", "action": "deploy", "scope": "standing", "expiresAt": "2027-02-03T04:05:06.000Z",
            "fulfillmentTarget": { "profileId": "pr", "key": "k", "expectedValue": 3 } }))
            .await,
    );
    let fulfillment = r#"{"profileId":"pr","key":"k","expectedValue":3}"#;
    let cells =
        [(3, "permission"), (4, "P"), (5, "pb"), (9, "deploy"), (10, "standing"), (11, "2027-02-03T04:05:06.000Z"), (14, fulfillment)];
    assert_eq!(full_row(&w, &permission).await, expected(&w, &cells));
    let credential = id_of(&w.ask(json!({ "type": "credential", "title": "C", "body": "cb", "envVar": " TOKEN_X " })).await);
    assert_eq!(full_row(&w, &credential).await, expected(&w, &[(3, "credential"), (4, "C"), (5, "cb"), (12, "TOKEN_X")]));
    let notice = id_of(&w.ask(json!({ "type": "notice", "title": "N", "body": "nb" })).await);
    assert_eq!(full_row(&w, &notice).await, expected(&w, &[(3, "notice"), (4, "N"), (5, "nb"), (15, "notice"), (20, "1")]));
}

#[tokio::test]
async fn a_null_for_an_optional_argument_is_a_schema_error_and_files_nothing_while_an_unknown_value_is_still_kept() {
    let w = world().await;
    let optional = [
        "type",
        "body",
        "detail",
        "options",
        "recommendation",
        "taskId",
        "action",
        "scope",
        "expiresAt",
        "envVar",
        "supersedes",
        "provisionTo",
        "fulfillmentTarget",
        "attachments",
    ];
    for field in optional {
        let mut args = json!({ "title": "T", "body": "b" });
        args[field] = Value::Null;
        let refused = w.try_ask_as(SessionRole::Manager, args).await.map_err(|e| e.code.0);
        assert_eq!(refused, Err(-32602), "{field}");
    }
    let nested = json!({ "title": "T", "body": "b", "type": "credential", "provisionTo": { "connection": { "name": "n", "host": "h" }, "binding": null } });
    assert_eq!(w.try_ask_as(SessionRole::Manager, nested).await.map_err(|e| e.code.0), Err(-32602), "provisionTo.binding");
    assert_eq!(w.question_count().await, 0, "nothing was filed by any of them");
    let kept = json!({ "title": "T", "body": "b", "type": "permission", "action": "x", "fulfillmentTarget": { "profileId": "p", "key": "k", "expectedValue": null } });
    assert!(w.ask(kept).await["questionId"].is_string(), "`expectedValue` is `z.unknown()`: an explicit null is a value");
}
