use loom_contract::maybe::Maybe;
use serde_json::{json, Value};

use super::*;
use crate::testing::{booted, count, insert_agent_row, insert_project, insert_row, insert_session_row, mem};

fn agent(id: &str, project: &str) -> Agent {
    Agent {
        id: id.into(),
        project_id: project.into(),
        name: id.into(),
        startup_prompt: String::new(),
        position: 0,
        profile_id: None,
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: vec![],
    }
}

async fn store_with_agent() -> (Store, crate::testing::TempDir) {
    let (store, home) = booted("agent-writes").await;
    store
        .call(|c| {
            insert_project(c, "p");
            insert_agent_row(c, "p", "a");
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

fn plan(patch: AgentPatch) -> UpdatePlan {
    UpdatePlan { agent_id: "a".into(), patch, audit: None, mark_bindings: None, reset_human_schedules: false }
}

#[tokio::test]
async fn a_create_that_decide_refuses_inserts_nothing() {
    let (store, _home) = store_with_agent().await;
    let out = store.agent_create_with(|_| Err::<Agent, _>("no")).await.unwrap();
    assert_eq!(out.unwrap_err(), "no");
    assert_eq!(store.agents_list("p".into()).await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_create_reads_the_row_back_with_control_bytes_stripped_and_decide_sees_the_siblings() {
    let (store, _home) = store_with_agent().await;
    let created = store
        .agent_create_with(|facts| {
            let mut new = agent("n", "p");
            new.position = facts.agents_in_project("p").len() as i64;
            new.startup_prompt = "a\u{0}b".into();
            Ok::<_, ()>(new)
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!((created.position, created.startup_prompt.as_str()), (1, "ab"));
}

#[tokio::test]
async fn a_database_fault_in_a_fact_read_is_an_error_never_an_absent_row() {
    let conn = mem();
    conn.execute("DROP TABLE agents", []).unwrap();
    let facts = Facts::new(&conn);
    assert_eq!(facts.agent("a"), None);
    assert!(facts.finish().is_err());
}

#[tokio::test]
async fn an_edit_writes_the_audit_event_then_the_patch_and_answers_the_row_and_what_changed() {
    let (store, _home) = store_with_agent().await;
    let audit = EventInput { kind: "agent_profile_rebind".into(), detail: json!({"agentId": "a"}), ..EventInput::default() };
    let out = store
        .agent_update_with(move |facts| {
            assert!(facts.agent("a").is_some());
            let patch = AgentPatch { name: Some("Renamed".into()), ..AgentPatch::default() };
            Ok::<_, ()>((UpdatePlan { audit: Some(audit), ..plan(patch) }, 7))
        })
        .await
        .unwrap()
        .unwrap();
    let (updated, derived) = out;
    assert_eq!((updated.name_changed, updated.inbox_changed, derived), (true, false, 7));
    assert_eq!(updated.agent.unwrap().name, "Renamed");
    let events = store.events_since(0, 100).await.unwrap();
    assert_eq!(events.iter().filter(|e| e.event.kind == "agent_profile_rebind").count(), 1);
}

#[tokio::test]
async fn a_patch_that_leaves_the_binding_alone_audits_nothing_whatever_the_agent_is_bound_to() {
    let (store, _home) = store_with_agent().await;
    let rig = |id: &str| Profile {
        id: id.into(),
        name: id.into(),
        role: None,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: true,
        no_commit: false,
        harness: None,
        codex_provider: None,
    };
    store.profile_insert(rig("manager-rig")).await.unwrap();
    let mut bound = agent("a", "p");
    bound.profile_id = Some("manager-rig".into());
    let (untouched, cleared) = store
        .call(move |c| {
            let facts = Facts::new(c);
            let untouched = facts.rebind_audit(&bound, &AgentPatch::default(), "setup");
            let cleared = facts.rebind_audit(&bound, &AgentPatch { profile_id: Maybe::Null, ..AgentPatch::default() }, "setup");
            Ok((untouched, cleared))
        })
        .await
        .unwrap();
    assert!(untouched.0.is_none() && untouched.1.is_none());
    assert!(cleared.0.is_some() && cleared.1.is_some(), "clearing a restricted rig is a rebind that is audited");
}

#[tokio::test]
async fn an_edit_decide_refuses_writes_nothing_and_no_event() {
    let (store, _home) = store_with_agent().await;
    let out = store.agent_update_with(|_| Err::<(UpdatePlan, ()), _>("refused")).await.unwrap();
    assert_eq!(out.err(), Some("refused"));
    assert_eq!(store.events_since(0, 100).await.unwrap().len(), 0);
}

#[tokio::test]
async fn a_failed_audit_write_never_fails_an_edit_that_is_already_persisted() {
    let (store, _home) = store_with_agent().await;
    store.call(|c| Ok(c.execute("DROP TABLE orchestration_events", [])?)).await.unwrap();
    let audit = EventInput { kind: "agent_profile_rebind".into(), detail: json!({}), ..EventInput::default() };
    let patch = AgentPatch { startup_prompt: Some("kept".into()), ..AgentPatch::default() };
    let (updated, ()) =
        store.agent_update_with(move |_| Ok::<_, ()>((UpdatePlan { audit: Some(audit), ..plan(patch) }, ()))).await.unwrap().unwrap();
    assert_eq!(updated.agent.unwrap().startup_prompt, "kept");
}

#[tokio::test]
async fn an_edit_that_clears_and_one_that_leaves_the_profile_differ() {
    let (store, _home) = store_with_agent().await;
    store.agent_update("a".into(), AgentPatch { profile_id: Maybe::Value("pr".into()), ..AgentPatch::default() }).await.unwrap();
    let keep = AgentPatch { startup_prompt: Some("x".into()), ..AgentPatch::default() };
    let (kept, ()) = store.agent_update_with(move |_| Ok::<_, ()>((plan(keep), ()))).await.unwrap().unwrap();
    assert_eq!(kept.agent.unwrap().profile_id.as_deref(), Some("pr"));
    let clear = AgentPatch { profile_id: Maybe::Null, ..AgentPatch::default() };
    let (cleared, ()) = store.agent_update_with(move |_| Ok::<_, ()>((plan(clear), ()))).await.unwrap().unwrap();
    assert_eq!(cleared.agent.unwrap().profile_id, None);
}

fn schedule_owners(conn: &Connection) -> Vec<(String, Option<String>)> {
    let mut stmt = conn.prepare("SELECT id, created_by FROM schedules ORDER BY id").unwrap();
    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

#[tokio::test]
async fn a_rebind_plan_demotes_the_agents_human_schedules_and_no_one_elses_before_the_patch_lands() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_agent_row(c, "p", "other");
            for (id, agent, by) in [("s1", "a", "human"), ("s2", "a", "agent"), ("s3", "other", "human")] {
                insert_row(c, "schedules", &[("id", id), ("agent_id", agent), ("created_by", by)]);
            }
            insert_row(c, "schedules", &[("id", "s4"), ("agent_id", "a")]);
            Ok(())
        })
        .await
        .unwrap();
    let patch = AgentPatch { profile_id: Maybe::Value("pr".into()), ..AgentPatch::default() };
    store.agent_update_with(move |_| Ok::<_, ()>((UpdatePlan { reset_human_schedules: true, ..plan(patch) }, ()))).await.unwrap().unwrap();
    let owners = store.call(|c| Ok(schedule_owners(c))).await.unwrap();
    assert_eq!(
        owners,
        [
            ("s1".into(), Some("agent".into())),
            ("s2".into(), Some("agent".into())),
            ("s3".into(), Some("human".into())),
            ("s4".into(), None),
        ],
        "a legacy row with no owner stays without one"
    );
}

#[tokio::test]
async fn an_edit_that_is_not_a_rebind_leaves_a_human_schedule_human() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "schedules", &[("id", "s1"), ("agent_id", "a"), ("created_by", "human")]);
            Ok(())
        })
        .await
        .unwrap();
    let patch = AgentPatch { startup_prompt: Some("x".into()), ..AgentPatch::default() };
    store.agent_update_with(move |_| Ok::<_, ()>((UpdatePlan::edit("a", patch), ()))).await.unwrap().unwrap();
    assert_eq!(store.call(|c| Ok(schedule_owners(c))).await.unwrap(), [("s1".into(), Some("human".into()))]);
}

fn pending_question(conn: &Connection, id: &str, filer: &str, connection: &str) {
    insert_row(
        conn,
        "questions",
        &[
            ("id", id),
            ("project_id", "p"),
            ("session_id", filer),
            ("filed_by_session_id", filer),
            ("provision_binding_state", "pending"),
            ("provision_connection_id", connection),
        ],
    );
}

fn binding_state(conn: &Connection, id: &str) -> String {
    conn.query_row("SELECT provision_binding_state FROM questions WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

#[tokio::test]
async fn a_grant_satisfies_only_this_agents_pending_questions_for_that_connection() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_agent_row(c, "p", "other");
            insert_session_row(c, "p", "a", "s-mine");
            insert_session_row(c, "p", "other", "s-theirs");
            pending_question(c, "q-mine", "s-mine", "c1");
            pending_question(c, "q-other-conn", "s-mine", "c2");
            pending_question(c, "q-theirs", "s-theirs", "c1");
            Ok(())
        })
        .await
        .unwrap();
    let patch = AgentPatch { connections: Some(vec!["c1".into()]), ..AgentPatch::default() };
    let (updated, ()) = store
        .agent_update_with(move |_| Ok::<_, ()>((UpdatePlan { mark_bindings: Some(vec!["c1".into()]), ..plan(patch) }, ())))
        .await
        .unwrap()
        .unwrap();
    assert!(updated.inbox_changed);
    let states = store.call(|c| Ok(["q-mine", "q-other-conn", "q-theirs"].map(|q| binding_state(c, q)))).await.unwrap();
    assert_eq!(states, ["applied", "pending", "pending"]);
}

#[test]
fn no_connection_ids_means_no_write_and_no_inbox_change() {
    let conn = mem();
    assert!(!mark_bindings_applied(&conn, "a", &[]).unwrap());
    assert!(!mark_bindings_applied(&conn, "a", &["c".into()]).unwrap());
}

#[tokio::test]
async fn an_add_one_that_decide_refuses_changes_nothing() {
    let (store, _home) = store_with_agent().await;
    let out = store.agent_add_connection_with(|_| Err::<(String, String), _>("no")).await.unwrap();
    assert_eq!(out.err(), Some("no"));
    assert!(store.agent_get("a".into()).await.unwrap().unwrap().connections.is_empty());
}

#[tokio::test]
async fn an_add_one_adds_once_and_the_second_time_says_it_was_not_added() {
    let (store, _home) = store_with_agent().await;
    let add = |store: Store| async move {
        store.agent_add_connection_with(|_| Ok::<_, ()>(("a".to_owned(), "c1".to_owned()))).await.unwrap().unwrap().unwrap()
    };
    let first = add(store.clone()).await;
    let second = add(store.clone()).await;
    assert_eq!((first.added, second.added), (true, false));
    assert_eq!(second.agent.unwrap().connections, ["c1"]);
}

#[tokio::test]
async fn an_add_one_for_an_agent_that_is_gone_answers_none() {
    let (store, _home) = store_with_agent().await;
    let out = store.agent_add_connection_with(|_| Ok::<_, ()>(("ghost".to_owned(), "c1".to_owned()))).await.unwrap().unwrap();
    assert!(out.is_none());
}

#[tokio::test]
async fn decide_sees_the_connection_and_the_agent_at_the_instant_it_writes() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "connections", &[("id", "c1"), ("project_id", "p")]);
            Ok(())
        })
        .await
        .unwrap();
    let granted = store
        .agent_add_connection_with(|facts| -> Result<(String, String), &str> {
            let connection = facts.connection("c1").ok_or("connection not found")?;
            assert_eq!(connection.project_id.as_deref(), Some("p"));
            Ok(("a".to_owned(), connection.id))
        })
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(granted.added);
}

#[tokio::test]
async fn a_grant_check_is_answered_from_the_stores_own_facts() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "connections", &[("id", "scoped"), ("project_id", "p"), ("auth_scheme", "oauth2")]);
            insert_row(c, "capability_defs", &[("id", "d1"), ("slug", "gh"), ("requires_connection", "1")]);
            insert_row(c, "profiles", &[("id", "pr"), ("name", "n"), ("harness", "codex")]);
            Ok(())
        })
        .await
        .unwrap();
    let seen = store
        .agent_create_with(|facts| {
            let lookups: &dyn GrantLookups = facts;
            let seen = (
                lookups.connection_project("scoped"),
                lookups.connection_project("missing"),
                lookups.connection_auth_scheme("scoped"),
                lookups.capability_requires_connection("gh"),
                lookups.capability_requires_connection("nope"),
                lookups.profile_harness("pr"),
            );
            Err::<Agent, _>(seen)
        })
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(seen, (Some(Some("p".to_owned())), None, Some("oauth2".to_owned()), Some(true), None, Some(Harness::Codex)));
}

#[tokio::test]
async fn deleting_an_unknown_agent_is_not_found() {
    let (store, _home) = store_with_agent().await;
    assert!(matches!(store.agent_delete_if_idle("ghost".into()).await.unwrap(), AgentDelete::NotFound));
}

#[tokio::test]
async fn a_live_or_starting_session_refuses_the_delete_and_removes_nothing() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "sessions", &[("id", "s1"), ("project_id", "p"), ("agent_id", "a"), ("process_state", "live")]);
            insert_row(c, "sessions", &[("id", "s2"), ("project_id", "p"), ("agent_id", "a"), ("process_state", "starting")]);
            insert_row(c, "sessions", &[("id", "s3"), ("project_id", "p"), ("agent_id", "a"), ("process_state", "exited")]);
            Ok(())
        })
        .await
        .unwrap();
    assert!(matches!(store.agent_delete_if_idle("a".into()).await.unwrap(), AgentDelete::Live(2)));
    assert!(store.agent_get("a".into()).await.unwrap().is_some());
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM sessions"))).await.unwrap(), 3);
}

#[tokio::test]
async fn an_idle_agent_is_deleted_with_its_sessions_and_the_row_comes_back() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "sessions", &[("id", "s3"), ("project_id", "p"), ("agent_id", "a"), ("process_state", "exited")]);
            Ok(())
        })
        .await
        .unwrap();
    let AgentDelete::Deleted(gone) = store.agent_delete_if_idle("a".into()).await.unwrap() else { panic!("not deleted") };
    let (agent, deleted) = (gone.agent, gone.deleted);
    assert_eq!((agent.project_id.as_str(), deleted.session_ids), ("p", vec!["s3".to_owned()]));
    assert!(store.agent_get("a".into()).await.unwrap().is_none());
}

fn template_plan(agents: Vec<Agent>) -> ApplyPlan {
    ApplyPlan { agents, tasks: vec![], skipped: vec![], skipped_cards: vec![] }
}

#[tokio::test]
async fn a_template_plan_is_inserted_whole_and_a_refused_one_writes_nothing() {
    let (store, _home) = store_with_agent().await;
    let plan = template_plan(vec![agent("t1", "p"), agent("t2", "p")]);
    assert_eq!(store.template_apply_with(move |_| Ok::<_, String>(plan)).await.unwrap().unwrap().agents.len(), 2);
    assert_eq!(store.agents_list("p".into()).await.unwrap().len(), 3);
    let refused = store.template_apply_with(|_| Err::<ApplyPlan, _>("no".to_owned())).await.unwrap();
    assert_eq!(refused.unwrap_err(), "no");
    assert_eq!(store.agents_list("p".into()).await.unwrap().len(), 3);
}

#[tokio::test]
async fn a_template_plan_whose_later_insert_fails_rolls_the_earlier_ones_back() {
    let (store, _home) = store_with_agent().await;
    let plan = template_plan(vec![agent("fresh", "p"), agent("a", "p")]);
    assert!(store.template_apply_with(move |_| Ok::<_, String>(plan)).await.is_err(), "the second agent reuses an existing id");
    let names: Vec<String> = store.agents_list("p".into()).await.unwrap().into_iter().map(|a| a.id).collect();
    assert_eq!(names, ["a"], "the first insert was rolled back");
}

#[tokio::test]
async fn the_facts_a_template_reads_are_the_profiles_and_the_cards_in_board_order() {
    let (store, _home) = store_with_agent().await;
    store
        .call(|c| {
            insert_row(c, "profiles", &[("id", "pr1"), ("name", "Rig One")]);
            insert_row(c, "tasks", &[("id", "t-b"), ("project_id", "p"), ("title", "Second"), ("column_key", "todo"), ("position", "0")]);
            insert_row(c, "tasks", &[("id", "t-a"), ("project_id", "p"), ("title", "First"), ("column_key", "backlog"), ("position", "0")]);
            Ok(())
        })
        .await
        .unwrap();
    let titles = store.template_apply_with(|facts| Err::<ApplyPlan, _>(facts.task_titles("p"))).await.unwrap().unwrap_err();
    assert_eq!(titles, [("t-a".to_owned(), "First".to_owned()), ("t-b".to_owned(), "Second".to_owned())]);
    let profiles = store
        .template_apply_with(|facts| Err::<ApplyPlan, _>(facts.profiles().into_iter().map(|p| p.name).collect::<Vec<_>>()))
        .await
        .unwrap()
        .unwrap_err();
    assert!(profiles.contains(&"Rig One".to_owned()));
}
