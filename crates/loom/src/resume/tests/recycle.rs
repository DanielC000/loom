//! The spawning half of a manager recycle (`start_recycle_successor`) over the same real store, registry and fake claude as the fresh-start tests.

use std::time::Duration;

use loom_gateway::StartKind;
use loom_session::{Kind, Queued};

use super::*;
use crate::recycle::RecycleError;

async fn sql(rig: &Rig, text: &str) {
    let text = text.to_owned();
    rig.store.call(move |conn| Ok(conn.execute_batch(&text)?)).await.unwrap();
}

async fn kinds(rig: &Rig, kind: &str) -> Vec<(String, Option<String>, serde_json::Value)> {
    let kind = kind.to_owned();
    rig.store
        .call(move |conn| {
            let mut statement = conn.prepare(
                "SELECT manager_session_id, worker_session_id, detail_json FROM orchestration_events WHERE kind = ?1 ORDER BY rowid",
            )?;
            let rows = statement
                .query_map([kind], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?)))?
                .map(|row| row.map(|(m, w, d)| (m, w, serde_json::from_str(&d).unwrap_or_default())))
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap()
}

/// The first turn written to the `at`-th spawned child once its session is ready; the wait is on the child's own writes.
async fn first_turn(rig: &Rig, id: &str, at: usize) -> String {
    rig.svc.inner.start.registry().get(id).expect("live").mark_ready().await.unwrap();
    let child = rig.backend.fake.handle(at).expect("spawned");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut written: Vec<Vec<u8>> = Vec::new();
    while written.len() < 4 && tokio::time::Instant::now() < deadline {
        written.extend(child.written());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    String::from_utf8_lossy(&written[1]).into_owned()
}

async fn live_manager(rig: &Rig) -> Session {
    rig.svc.start("a", StartKind::Manager).await.unwrap()
}

#[tokio::test]
async fn a_recycle_starts_a_linked_marked_successor_one_generation_on_and_hands_it_the_handoff() {
    let rig = rig("recycle-ok").await;
    sql(&rig, "UPDATE agents SET startup_prompt = 'warm-up text' WHERE id = 'a'").await;
    let old = live_manager(&rig).await;
    sql(
        &rig,
        "CREATE TRIGGER seed_bail AFTER INSERT ON sessions BEGIN UPDATE sessions SET rate_limit_bailed_at = '2026-01-01T00:00:00.000Z' WHERE id = NEW.id; END;",
    )
    .await;
    let successor = rig.svc.start_recycle_successor(&old.id, "carry on from the handoff").await.unwrap();
    let fresh = &successor.session;
    assert_eq!(
        get(&rig, &fresh.id).await.rate_limit_bailed_at,
        None,
        "the flip live clears a bail marker the successor row was inserted with"
    );
    assert_eq!(
        (fresh.gen, fresh.recycled_from.as_deref(), fresh.role.as_deref(), fresh.process_state.as_str()),
        (1, Some(old.id.as_str()), Some("manager"), "live")
    );
    assert_eq!(get(&rig, &fresh.id).await.cwd, old.cwd, "a manager works in the project repo");
    assert_eq!(rig.backend.fake.spawns(), 2);
    let pending = rig.store.recycle_list_settle_pending().await.unwrap();
    assert_eq!(
        pending.iter().map(|p| (p.predecessor_id.as_str(), p.fresh_id.as_str())).collect::<Vec<_>>(),
        [(old.id.as_str(), fresh.id.as_str())],
        "the link and the settle marker are one write (decision 08c81809)"
    );
    assert!(rig.store.session_has_successor(old.id.clone()).await.unwrap());
    let begun = kinds(&rig, "recycle_begin").await;
    assert_eq!((begun.len(), begun[0].0.as_str(), &begun[0].2), (1, old.id.as_str(), &serde_json::json!({ "kind": "manager", "gen": 1 })));
    let turn = first_turn(&rig, &fresh.id, 1).await;
    assert!(turn.starts_with("## Where things live"), "the manager block frames the prompt, as a fresh manager's is framed: {turn}");
    assert!(turn.contains("warm-up text\n\n---\n[loom:continuation] You are the successor"), "{turn}");
    assert!(turn.contains("Predecessor's handoff:\n\ncarry on from the handoff"), "{turn}");
}

#[tokio::test]
async fn a_blank_handoff_is_refused_before_anything_is_written() {
    let rig = rig("recycle-blank").await;
    let old = live_manager(&rig).await;
    for blank in ["", "   \n\t "] {
        let error = rig.svc.start_recycle_successor(&old.id, blank).await.expect_err("refused");
        assert!(matches!(error, RecycleError::BlankContinuation), "{error:?}");
    }
    assert_eq!((events(&rig, "recycle_begin").await, rig.backend.fake.spawns()), (0, 1));
    assert!(rig.store.recycle_list_settle_pending().await.unwrap().is_empty());
}

#[test]
fn a_prompt_that_could_not_be_composed_refuses_the_recycle_and_a_composed_one_passes() {
    let error = crate::resume::recycle::require_prompt(None).expect_err("refused");
    assert!(matches!(error, RecycleError::PromptNotComposed), "{error:?}");
    assert_eq!(crate::resume::recycle::require_prompt(Some("the prompt".to_owned())).unwrap(), "the prompt");
}

#[tokio::test]
async fn the_anti_double_recycle_check_precedes_the_project_and_agent_reads() {
    let rig = rig("recycle-twice-order").await;
    let old = live_manager(&rig).await;
    rig.svc.start_recycle_successor(&old.id, "first").await.unwrap();
    sql(&rig, "PRAGMA foreign_keys = OFF; DELETE FROM agents WHERE id = 'a';").await;
    let error = rig.svc.start_recycle_successor(&old.id, "second").await.expect_err("refused");
    assert!(matches!(error, RecycleError::AlreadyRecycled), "TS answers 'already recycled' before it looks for the agent: {error:?}");
}

#[tokio::test]
async fn a_manager_is_recycled_at_most_once() {
    let rig = rig("recycle-twice").await;
    let old = live_manager(&rig).await;
    rig.svc.start_recycle_successor(&old.id, "first").await.unwrap();
    let error = rig.svc.start_recycle_successor(&old.id, "second").await.expect_err("refused");
    assert!(matches!(error, RecycleError::AlreadyRecycled), "{error:?}");
    assert_eq!(error.to_string(), "this manager has already been recycled — its successor is live");
    assert_eq!((events(&rig, "recycle_begin").await, rig.backend.fake.spawns()), (1, 2), "the second call spawned nothing");
}

#[tokio::test]
async fn only_a_manager_session_is_recycled() {
    let rig = rig("recycle-not-manager").await;
    let plain = rig.svc.start("a", StartKind::Plain).await.unwrap();
    for id in [plain.id.as_str(), "ghost"] {
        let error = rig.svc.start_recycle_successor(id, "x").await.expect_err("refused");
        assert!(matches!(error, RecycleError::NotManager), "{id}: {error:?}");
    }
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_barred_project_refuses_the_recycle_and_files_the_barred_event_leaving_the_manager_untouched() {
    let rig = rig_in("recycle-barred", &[], true).await;
    sql(
        &rig,
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role)
         VALUES ('old', 'p', 'a', '/r', 'live', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager')",
    )
    .await;
    let error = rig.svc.start_recycle_successor("old", "x").await.expect_err("refused");
    assert!(matches!(error, RecycleError::Barred), "{error:?}");
    let barred = kinds(&rig, "manager_session_barred").await;
    assert_eq!((barred.len(), barred[0].0.as_str(), barred[0].2["source"].as_str()), (1, "old", Some("recycle")));
    assert_eq!(
        (get(&rig, "old").await.process_state, events(&rig, "recycle_begin").await, rig.backend.fake.spawns()),
        ("live".to_owned(), 0, 0)
    );
}

#[tokio::test]
async fn a_row_pinned_grant_is_carried_from_the_old_row_to_the_successor() {
    let rig = rig("recycle-carry").await;
    let old = live_manager(&rig).await;
    sql(
        &rig,
        &format!("UPDATE sessions SET browser_testing = 1, vault_write = 1, no_commit = 1, scheduled_spawn = 1 WHERE id = '{}'", old.id),
    )
    .await;
    let fresh = rig.svc.start_recycle_successor(&old.id, "x").await.unwrap().session;
    let stored = get(&rig, &fresh.id).await;
    assert_eq!(
        (stored.browser_testing, stored.vault_write, stored.no_commit, stored.scheduled_spawn),
        (true, true, true, true),
        "decision acd3c688: what the successor holds is the old row's, never a re-resolve's"
    );
}

#[tokio::test]
async fn a_failed_spawn_unlinks_and_archives_the_successor_clears_the_marker_and_files_the_failure_under_the_predecessor() {
    let rig = rig("recycle-spawn-fails").await;
    let old = live_manager(&rig).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    let error = rig.svc.start_recycle_successor(&old.id, "x").await.expect_err("refused");
    assert!(matches!(error, RecycleError::SpawnFailed(_)), "{error:?}");
    let ids: Vec<String> = rig
        .store
        .call(|conn| {
            Ok(conn
                .prepare("SELECT id FROM sessions WHERE recycled_from IS NOT NULL OR gen = 1")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?)
        })
        .await
        .unwrap();
    assert_eq!(ids.len(), 1, "the successor's row stays, unlinked: {ids:?}");
    let failed = get(&rig, &ids[0]).await;
    assert_eq!((failed.recycled_from, failed.process_state.as_str()), (None, "exited"));
    assert!(failed.archived_at.is_some(), "archived, so the live list never shows it");
    assert!(
        failed.last_error.as_deref().is_some_and(|e| e.starts_with("session spawn failed before it could start: ")),
        "{:?}",
        failed.last_error
    );
    assert!(
        rig.store.recycle_list_settle_pending().await.unwrap().is_empty(),
        "the settle that would clear the marker is never reached (decision 08c81809)"
    );
    assert!(!rig.store.session_has_successor(old.id.clone()).await.unwrap());
    let filed = kinds(&rig, "recycle_failed").await;
    assert_eq!(
        (filed.len(), filed[0].0.as_str()),
        (1, old.id.as_str()),
        "filed under the predecessor, the one still live (decision 08320d02)"
    );
    assert_eq!(
        (filed[0].2["recycledFrom"].as_str(), filed[0].2["failedSuccessorId"].as_str()),
        (Some(old.id.as_str()), Some(ids[0].as_str()))
    );
    assert_eq!(get(&rig, &old.id).await.process_state, "live", "the predecessor was never touched");
    rig.backend.fail.store(false, Ordering::SeqCst);
    rig.svc.start_recycle_successor(&old.id, "again").await.expect("a failed attempt leaves the manager recyclable");
}

const PARK_UNTIL: &str = "2999-01-01T00:00:00.000Z";
const PARK_DEADLINE: &str = "2999-01-01T06:00:00.000Z";
const PARK_ERROR: &str = "usage limit — resumes 2999-01-01T00:00:00.000Z";
const CAP_AT: &str = "2026-12-01T00:00:00.000Z";

/// The predecessor is parked on a usage cap, with every loop-breaker field set so a carried counter would show.
async fn park(rig: &Rig, id: &str) {
    sql(
        rig,
        &format!(
            "UPDATE sessions SET rate_limited_until = '{PARK_UNTIL}', rate_limit_deadline = '{PARK_DEADLINE}', last_error = '{PARK_ERROR}',
               rate_limit_loop_last_cap_at = '{CAP_AT}', rate_limit_loop_recap_count = 2,
               rate_limit_loop_last_resumed_at = '2026-12-01T01:00:00.000Z', rate_limit_bailed_at = '2026-12-01T02:00:00.000Z'
             WHERE id = '{id}'"
        ),
    )
    .await;
}

/// @decision 198fcd14 + be7cda6f — the successor of a parked manager starts with the park on its row (resume-at, deadline, banner, cap instant) and
/// nothing else of the episode: not the re-cap count, the resume stamp or the bailed marker.
#[tokio::test]
async fn a_successor_inherits_the_predecessors_park_and_cap_instant_and_none_of_its_counters() {
    let rig = rig("recycle-inherits-park").await;
    let old = live_manager(&rig).await;
    park(&rig, &old.id).await;
    let fresh = rig.svc.start_recycle_successor(&old.id, "carry on").await.unwrap().session;
    let row = get(&rig, &fresh.id).await;
    assert_eq!(
        (row.rate_limited_until.as_deref(), row.rate_limit_deadline.as_deref(), row.last_error.as_deref()),
        (Some(PARK_UNTIL), Some(PARK_DEADLINE), Some(PARK_ERROR))
    );
    let state = rig.store.session_loop_breaker_state(fresh.id.clone()).await.unwrap().unwrap();
    assert_eq!(
        state.last_cap_at.as_deref(),
        Some(CAP_AT),
        "the cap instant is carried: the watcher compares the account record against it"
    );
    assert_eq!((state.recap_count, state.last_resumed_at), (0, None), "a new episode starts clean");
    assert_eq!(row.rate_limit_bailed_at, None);
    let handle = rig.svc.inner.start.registry().get(&fresh.id).expect("live");
    assert!(handle.snapshot().rate_limited, "the spawn-time hold applies: the successor starts held");
    assert_eq!(get(&rig, &old.id).await.rate_limited_until.as_deref(), Some(PARK_UNTIL), "the predecessor keeps its own park");
}

#[tokio::test]
async fn a_successor_of_an_unparked_manager_starts_unparked_and_unheld() {
    let rig = rig("recycle-no-park").await;
    let old = live_manager(&rig).await;
    let fresh = rig.svc.start_recycle_successor(&old.id, "carry on").await.unwrap().session;
    let row = get(&rig, &fresh.id).await;
    assert_eq!((row.rate_limited_until, row.rate_limit_deadline), (None, None));
    assert_eq!(rig.store.session_loop_breaker_state(fresh.id.clone()).await.unwrap().unwrap().last_cap_at, None);
    assert!(!rig.svc.inner.start.registry().get(&fresh.id).expect("live").snapshot().rate_limited);
}

/// The handoff of a held successor is written once, first, and with no note after it; a report the predecessor had queued waits behind it.
#[tokio::test]
async fn a_held_successors_handoff_is_delivered_once_and_first_and_a_carried_report_waits_behind_it() {
    let rig = rig("recycle-held-handoff").await;
    let old = live_manager(&rig).await;
    park(&rig, &old.id).await;
    let fresh = rig.svc.start_recycle_successor(&old.id, "carry on from the handoff").await.unwrap().session;
    let handle = rig.svc.inner.start.registry().get(&fresh.id).expect("live");
    let carried = handle.enqueue(Queued::new("a report the predecessor had queued", Kind::Agent), false).await.unwrap();
    assert!(matches!(carried, loom_session::EnqueueOutcome::Queued { .. }), "{carried:?}");
    handle.mark_ready().await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while handle.snapshot().queued < 2 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(handle.snapshot().queued, 2, "the handoff is queued with the report");
    assert!(rig.backend.fake.handle(1).expect("spawned").written().is_empty(), "nothing is written into the capped account");
    assert!(handle.resume_after_rate_limit().await.unwrap(), "the watcher's lift");
    let first = first_turn(&rig, &fresh.id, 1).await;
    assert!(first.contains("Predecessor's handoff:\n\ncarry on from the handoff"), "the handoff goes out first: {first}");
    let waiting: Vec<String> = handle.flush_pending().await.unwrap().into_iter().map(|m| m.text).collect();
    assert_eq!(waiting, ["a report the predecessor had queued"], "the report waits behind the handoff, and no note joined it");
}

/// @decision be7cda6f — a successor that never starts is archived without the park it inherited.
#[tokio::test]
async fn a_successor_that_fails_to_start_is_archived_without_the_park_it_inherited() {
    let rig = rig("recycle-fails-parked").await;
    let old = live_manager(&rig).await;
    park(&rig, &old.id).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    rig.svc.start_recycle_successor(&old.id, "x").await.expect_err("refused");
    let failed: Vec<String> = rig
        .store
        .call(|conn| Ok(conn.prepare("SELECT id FROM sessions WHERE gen = 1")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?))
        .await
        .unwrap();
    assert_eq!(failed.len(), 1, "{failed:?}");
    let row = get(&rig, &failed[0]).await;
    assert_eq!((row.rate_limited_until, row.rate_limit_deadline), (None, None), "no park on a row that never started");
    let state = rig.store.session_loop_breaker_state(failed[0].clone()).await.unwrap().unwrap();
    assert_eq!(state.last_cap_at, None, "nor its cap instant");
    assert!(
        row.last_error.as_deref().is_some_and(|e| e.starts_with("session spawn failed before it could start: ")),
        "{:?}",
        row.last_error
    );
    assert_eq!(get(&rig, &old.id).await.rate_limited_until.as_deref(), Some(PARK_UNTIL), "the live predecessor keeps its park");
}
