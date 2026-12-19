//! The fresh session start (`POST /api/agents/:id/sessions`) over the same real store, registry and prepare step as the resume tests.

use loom_gateway::{StartFailure, StartKind};

use super::*;

async fn sql(rig: &Rig, text: &'static str) {
    rig.store.call(move |conn| Ok(conn.execute_batch(text)?)).await.unwrap();
}

async fn session_count(rig: &Rig) -> i64 {
    rig.store.call(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?)).await.unwrap()
}

fn spawn_args(rig: &Rig, at: usize) -> Vec<String> {
    rig.backend.args.lock().unwrap()[at].clone()
}

#[tokio::test]
async fn an_unknown_agent_is_refused_before_anything_is_written() {
    let rig = rig("fresh-404").await;
    let error = rig.svc.start("ghost", StartKind::Manager).await.expect_err("refused");
    assert!(matches!(error, ResumeError::AgentNotFound), "{error:?}");
    assert_eq!(error.into_start_failure(), StartFailure::AgentNotFound);
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0));
}

#[tokio::test]
async fn a_manager_start_inserts_a_live_row_and_spawns_a_fresh_claude() {
    let rig = rig("fresh-manager").await;
    sql(
        &rig,
        "CREATE TRIGGER seed_bail AFTER INSERT ON sessions BEGIN UPDATE sessions SET rate_limit_bailed_at = '2026-01-01T00:00:00.000Z' WHERE id = NEW.id; END;",
    )
    .await;
    let started = rig.svc.start("a", StartKind::Manager).await.unwrap();
    assert_eq!(get(&rig, &started.id).await.rate_limit_bailed_at, None, "the flip live clears a bail marker the row was inserted with");
    assert_eq!((started.process_state.as_str(), started.busy, started.role.as_deref()), ("live", false, Some("manager")));
    let stored = get(&rig, &started.id).await;
    assert_eq!(
        (stored.process_state.as_str(), stored.cwd.as_str(), stored.forced_plain, stored.parent_session_id, stored.resumability.as_str()),
        ("live", &*rig.fx.cwd.to_string_lossy(), None, None, "unknown")
    );
    let args = spawn_args(&rig, 0);
    assert!(!args.iter().any(|arg| arg == "--resume" || arg == "--fork-session"), "a fresh start resumes nothing: {args:?}");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_plain_start_forces_plain_and_an_auto_start_follows_the_profile() {
    let rig = rig("fresh-kinds").await;
    sql(
        &rig,
        "INSERT INTO profiles (id, name, role) VALUES ('rig-worker', 'rig', 'worker');
         INSERT INTO agents (id, project_id, name, profile_id) VALUES ('bound', 'p', 'bound', 'rig-worker');",
    )
    .await;
    let auto = rig.svc.start("bound", StartKind::Auto).await.unwrap();
    assert_eq!((auto.role.as_deref(), get(&rig, &auto.id).await.forced_plain), (Some("worker"), Some(false)));
    let plain = rig.svc.start("bound", StartKind::Plain).await.unwrap();
    assert_eq!((plain.role.as_deref(), get(&rig, &plain.id).await.forced_plain), (None, Some(true)));
    let bare = rig.svc.start("a", StartKind::Auto).await.unwrap();
    assert_eq!((bare.role.as_deref(), get(&rig, &bare.id).await.forced_plain), (None, Some(false)));
}

#[tokio::test]
async fn a_second_live_manager_of_the_agent_is_refused_naming_the_holder_and_writes_nothing() {
    let rig = rig("fresh-second-manager").await;
    let first = rig.svc.start("a", StartKind::Manager).await.unwrap();
    let error = rig.svc.start("a", StartKind::Manager).await.expect_err("refused");
    assert!(matches!(&error, ResumeError::SecondLiveManager { holder } if *holder == first.id), "{error:?}");
    let StartFailure::SecondLiveManager { message, holder_session_id } = error.into_start_failure() else { panic!("not a 409") };
    assert_eq!(holder_session_id, first.id);
    assert_eq!(
        message,
        format!(
            "a live or starting manager session already exists for this agent ({}) — stop it, or recycle it, before starting another",
            first.id
        )
    );
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (1, 1));
}

/// A role-omitted start that a profile resolves to manager is refused at the same chokepoint as an explicit one.
#[tokio::test]
async fn a_profile_derived_manager_is_refused_beside_a_live_manager_too() {
    let rig = rig("fresh-profile-manager").await;
    sql(
        &rig,
        "INSERT INTO profiles (id, name, role) VALUES ('rig-mgr', 'rig', 'manager');
         INSERT INTO agents (id, project_id, name, profile_id) VALUES ('boss', 'p', 'boss', 'rig-mgr');",
    )
    .await;
    let auto = rig.svc.start("boss", StartKind::Auto).await.unwrap();
    assert_eq!(auto.role.as_deref(), Some("manager"));
    let error = rig.svc.start("boss", StartKind::Auto).await.expect_err("refused");
    assert!(matches!(error, ResumeError::SecondLiveManager { .. }), "{error:?}");
    let plain = rig.svc.start("boss", StartKind::Plain).await.unwrap();
    assert_eq!(plain.role, None, "a forced-plain start is no manager and is not refused");
}

#[tokio::test]
async fn a_manager_start_in_a_barred_project_is_refused_and_a_plain_one_is_not() {
    let rig = rig_in("fresh-barred", &[], true).await;
    let error = rig.svc.start("a", StartKind::Manager).await.expect_err("refused");
    assert!(matches!(error, ResumeError::ManagerBarred), "{error:?}");
    assert_eq!(error.into_start_failure(), StartFailure::Other(MANAGER_SESSION_BARRED.to_owned()));
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0));
    rig.svc.start("a", StartKind::Plain).await.unwrap();
}

/// The human-REST manager start vouches for the human: a worker profile carrying a human-set grant is not refused for it (decision acd3c688).
#[tokio::test]
async fn a_manager_start_of_a_worker_profile_with_a_human_grant_is_allowed() {
    let rig = rig("fresh-human-authority").await;
    sql(
        &rig,
        "INSERT INTO profiles (id, name, role, vault_write) VALUES ('rig-worker', 'rig', 'worker', 1);
         INSERT INTO agents (id, project_id, name, profile_id) VALUES ('bound', 'p', 'bound', 'rig-worker');",
    )
    .await;
    let started = rig.svc.start("bound", StartKind::Manager).await.unwrap();
    assert_eq!(started.role.as_deref(), Some("manager"));
}

const WORKER_WITH_VAULT_GRANT: &str = "INSERT INTO profiles (id, name, role, vault_write) VALUES ('rig-worker', 'rig', 'worker', 1);
     INSERT INTO agents (id, project_id, name, profile_id) VALUES ('bound', 'p', 'bound', 'rig-worker');";

/// An agent caller (the setup assistant's `session_spawn`) never vouches for the human: the same start the REST route allows is refused for the grant
/// it would carry onto the manager role, and nothing is written or spawned (decisions acd3c688, e9ba867f).
#[tokio::test]
async fn an_agent_driven_manager_start_of_a_worker_profile_with_a_human_grant_is_refused() {
    let rig = rig("fresh-agent-manager-carryover").await;
    sql(&rig, WORKER_WITH_VAULT_GRANT).await;
    let error = rig.svc.start("bound", StartKind::ManagerByAgent).await.expect_err("refused");
    assert!(matches!(error, ResumeError::Resolve(_)), "{error:?}");
    let StartFailure::Other(text) = error.into_start_failure() else { panic!("not the route's plain failure") };
    assert!(
        text.starts_with(
            "cannot spawn as role \"manager\": the bound profile's own role is \"worker\" and it (or this agent) carries human-set "
        ) && text.ends_with("ask the human to authorize this spawn, or rebind a profile without them"),
        "{text}"
    );
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (0, 0));
    assert!(rig.svc.start("bound", StartKind::Manager).await.is_ok(), "the human-REST kind still vouches for the same agent");
}

#[tokio::test]
async fn an_agent_driven_manager_start_is_a_manager_start_in_every_other_way() {
    let rig = rig("fresh-agent-manager").await;
    let started = rig.svc.start("a", StartKind::ManagerByAgent).await.unwrap();
    assert_eq!((started.process_state.as_str(), started.role.as_deref()), ("live", Some("manager")));
    assert_eq!(get(&rig, &started.id).await.forced_plain, None, "`startManager` leaves the human's intent null");
    let error = rig.svc.start("a", StartKind::ManagerByAgent).await.expect_err("refused");
    assert!(matches!(&error, ResumeError::SecondLiveManager { holder } if *holder == started.id), "{error:?}");
    let barred = rig_in("fresh-agent-manager-barred", &[], true).await;
    let error = barred.svc.start("a", StartKind::ManagerByAgent).await.expect_err("refused");
    assert!(matches!(error, ResumeError::ManagerBarred), "{error:?}");
}

/// A forced-plain start enforces the check too, but with no explicit role there is nothing to diverge from and the profile is never read, so it
/// carries no grant and is not refused (`explicitRoleGrantCarryoverError` returns null for an undefined role; `resolveAgentSpawn` drops the profile).
#[tokio::test]
async fn a_plain_start_enforces_the_check_and_a_worker_profile_with_a_human_grant_carries_nothing_onto_it() {
    let rig = rig("fresh-plain-enforced").await;
    sql(&rig, WORKER_WITH_VAULT_GRANT).await;
    let plain = rig.svc.start("bound", StartKind::Plain).await.unwrap();
    assert_eq!(plain.role, None);
    let stored = get(&rig, &plain.id).await;
    assert_eq!(
        (stored.vault_write, stored.forced_plain),
        (false, Some(true)),
        "the profile's grant was not carried onto the plain session"
    );
}

#[tokio::test]
async fn a_failed_spawn_leaves_the_row_exited_with_its_error() {
    let rig = rig("fresh-spawn-fails").await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    let error = rig.svc.start("a", StartKind::Manager).await.expect_err("refused");
    assert!(matches!(error, ResumeError::Launch(_) | ResumeError::Start(_)), "{error:?}");
    let ids: Vec<String> = rig
        .store
        .call(|conn| Ok(conn.prepare("SELECT id FROM sessions")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?))
        .await
        .unwrap();
    assert_eq!(ids.len(), 1, "the row of a failed start stays");
    let stored = get(&rig, &ids[0]).await;
    assert_eq!(stored.process_state, "exited");
    assert!(
        stored.last_error.as_deref().is_some_and(|text| text.starts_with("session spawn failed before it could start: ")),
        "{:?}",
        stored.last_error
    );
    rig.backend.fail.store(false, Ordering::SeqCst);
    rig.svc.start("a", StartKind::Manager).await.expect("an exited manager does not hold the slot");
}

/// The check and the insert are one decision under the gate: without it both starts read an empty registry and both spawn.
#[tokio::test]
async fn two_simultaneous_manager_starts_of_one_agent_spawn_exactly_one() {
    let rig = rig("fresh-concurrent-managers").await;
    let (first, second) = tokio::join!(rig.svc.start("a", StartKind::Manager), rig.svc.start("a", StartKind::Manager));
    let (started, refused) = match (first, second) {
        (Ok(started), Err(refused)) | (Err(refused), Ok(started)) => (started, refused),
        (first, second) => panic!("exactly one start must win: {first:?} / {second:?}"),
    };
    assert!(matches!(&refused, ResumeError::SecondLiveManager { holder } if *holder == started.id), "{refused:?}");
    assert_eq!((session_count(&rig).await, rig.backend.fake.spawns()), (1, 1));
}

/// A manager is a transcript-root-deny role, so a codex-pinned manager profile is forced to claude and the start files the audit row naming why.
/// (`locked_role_skills_dropped` cannot be filed by this route: only an explicit role that diverges from a LOCKED profile role drops skills, and
/// the one explicit role here is the manager, which is not locked.)
#[tokio::test]
async fn a_start_that_forces_a_codex_manager_to_claude_files_its_audit_event() {
    let rig = rig("fresh-role-forced").await;
    sql(
        &rig,
        "INSERT INTO profiles (id, name, role, harness) VALUES ('rig-mgr', 'rig', 'manager', 'codex');
         INSERT INTO agents (id, project_id, name, profile_id) VALUES ('boss', 'p', 'boss', 'rig-mgr');",
    )
    .await;
    let started = rig.svc.start("boss", StartKind::Manager).await.unwrap();
    assert_eq!(get(&rig, &started.id).await.harness, None, "the row is pinned to claude");
    let id = started.id.clone();
    let rows: Vec<(String, Option<String>, String)> = rig
        .store
        .call(move |conn| {
            let mut statement = conn.prepare(
                "SELECT manager_session_id, worker_session_id, detail_json FROM orchestration_events WHERE kind = 'harness_role_forced_claude'",
            )?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    let (manager, worker, detail) = &rows[0];
    assert_eq!((manager.as_str(), worker.as_deref()), (id.as_str(), Some(id.as_str())));
    let detail: serde_json::Value = serde_json::from_str(detail).unwrap();
    assert_eq!(
        (detail["role"].as_str(), detail["agentId"].as_str(), detail["profileId"].as_str()),
        (Some("manager"), Some("boss"), Some("rig-mgr"))
    );
    assert!(detail["reason"].as_str().is_some_and(|reason| reason.contains("FORCED to claude for role \"manager\"")), "{detail}");
    assert_eq!(rig.backend.fake.spawns(), 1, "an audit row never gates the start");
}

/// A store fault while the row goes live is worded as a start, not a resume.
#[tokio::test]
async fn a_rolled_back_fresh_start_never_words_its_error_as_a_resume() {
    let rig = rig("fresh-rollback-text").await;
    let store_fault = ResumeError::Store(loom_store::StoreError::ThreadGone);
    assert_eq!(store_fault.text_for(Door::Start), "the session could not be started: its record could not be read or written");
    assert_eq!(store_fault.text_for(Door::Resume), "the session could not be resumed: its record could not be read or written");
    let row = rig.svc.start("a", StartKind::Plain).await.unwrap();
    rig.svc.roll_back(&get(&rig, &row.id).await, &store_fault, Door::Start).await;
    let stored = get(&rig, &row.id).await;
    assert_eq!(
        stored.last_error.as_deref(),
        Some("session spawn failed before it could start: the session could not be started: its record could not be read or written")
    );
}

#[tokio::test]
async fn a_start_error_maps_to_the_failure_the_route_answers() {
    assert_eq!(ResumeError::ProjectNotFound.into_start_failure(), StartFailure::Other("project not found".to_owned()));
    assert_eq!(
        ResumeError::Store(loom_store::StoreError::ThreadGone).into_start_failure(),
        StartFailure::Other("the session could not be started: its record could not be read or written".to_owned())
    );
    assert_eq!(
        ResumeError::TaskFailed.into_start_failure(),
        StartFailure::Other("the session could not be started: the start task failed".to_owned())
    );
}
