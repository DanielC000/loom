//! The whole manager recycle (`Recycler::recycle_manager`): the start, the ownership transfer, the carry and the live settle, over the real store, the real
//! registry and the fake claude. The settle's pace is the env knobs, set short here; the ordering of its decisions is pinned by `recycle::settle`'s own
//! tests over a paused clock, so nothing here waits on a fixed time for something NOT to happen.

use std::sync::Mutex as StdMutex;
use std::time::Duration;

use loom_gateway::StartKind;
use tokio_util::sync::CancellationToken;

use super::*;
use crate::cap_queue::CapQueue;
use crate::nudge::{DurableNudges, Nudges};
use crate::recycle::{Lifecycle, Recycler};

const FAST: [(&str, &str); 3] = [
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_FLUSH_DELAY_MS", "20"),
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS", "10"),
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS", "10"),
];

/// A recycler whose daemon booted before every event of the test: every pair is retired in this process.
fn recycler(rig: &Rig) -> Recycler {
    recycler_booted_at(rig, 0)
}

/// A recycler whose daemon booted when the log's highest `seq` was `boot_seq`: a retirement at or below it belongs to the boot's worker scope.
fn recycler_booted_at(rig: &Rig, boot_seq: i64) -> Recycler {
    recycler_sending_to(rig, boot_seq, durable(rig))
}

/// A recycler whose nudges go to `nudges`.
fn recycler_sending_to(rig: &Rig, boot_seq: i64, nudges: Arc<dyn Nudges>) -> Recycler {
    recycler_pausing_with(rig, boot_seq, nudges, Arc::new(loom_gateway::PauseLatch::new()))
}

/// A recycler whose recovery questions read `pause`, the latch a test sets.
fn recycler_pausing_with(rig: &Rig, boot_seq: i64, nudges: Arc<dyn Nudges>, pause: Arc<dyn crate::wake::PauseControl>) -> Recycler {
    let queue = Arc::new(StdMutex::new(CapQueue::new(Arc::new(loom_session::SystemClock), None)));
    let env = &rig.svc.inner.env;
    Recycler::new(
        rig.svc.clone(),
        rig.store.clone(),
        Arc::clone(&rig.svc.inner.start),
        queue,
        env,
        Lifecycle { draining: CancellationToken::new(), boot_seq, pause },
        nudges,
    )
}

/// The rig's own production nudge sink.
fn durable(rig: &Rig) -> Arc<DurableNudges> {
    Arc::clone(&rig.nudges)
}

/// A recycler that booted after every event the test has filed so far.
async fn recycler_booted_after_the_test_began(rig: &Rig) -> Recycler {
    recycler_booted_at(rig, rig.store.events_max_seq().await.unwrap())
}

async fn sql(rig: &Rig, text: &str) {
    let text = text.to_owned();
    rig.store.call(move |conn| Ok(conn.execute_batch(&text)?)).await.unwrap();
}

async fn events_of(rig: &Rig, kind: &str, manager: &str) -> Vec<serde_json::Value> {
    let (kind, manager) = (kind.to_owned(), manager.to_owned());
    rig.store
        .call(move |conn| {
            let mut statement =
                conn.prepare("SELECT detail_json FROM orchestration_events WHERE kind = ?1 AND manager_session_id = ?2 ORDER BY rowid")?;
            let rows = statement
                .query_map([kind, manager], |r| r.get::<_, String>(0))?
                .map(|row| row.map(|d| serde_json::from_str(&d).unwrap_or_default()))
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap()
}

/// Waits for `condition` to hold by polling the observable state. The wait is on the asserted fact itself; the bound only caps how long a failure takes.
async fn until<F: std::future::Future<Output = bool>>(what: &str, mut condition: impl FnMut() -> F) {
    let deadline = tokio::time::Instant::now() + WAIT_BOUND;
    while !condition().await {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn marker_cleared(rig: &Rig) -> bool {
    rig.store.recycle_list_settle_pending().await.unwrap().is_empty()
}

fn alive(rig: &Rig, id: &str) -> bool {
    rig.svc.inner.start.registry().get(id).is_some_and(|handle| handle.snapshot().alive)
}

async fn manager_with_worker(rig: &Rig) -> Session {
    let old = rig.svc.start("a", StartKind::Manager).await.unwrap();
    sql(
        rig,
        &format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, parent_session_id)
             VALUES ('w1', 'p', 'a', '/w', 'live', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{}')",
            old.id
        ),
    )
    .await;
    old
}

#[tokio::test]
async fn a_ready_successor_owns_the_fleet_and_the_predecessor_is_then_stopped_and_the_marker_cleared() {
    let rig = rig_in("recycle-live-ok", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let recycled = recycler(&rig).recycle_manager(&old.id, "the handoff").await.unwrap();
    assert_eq!(recycled.gen, 1);
    let fresh = recycled.new_manager_session_id;
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()), "the live worker moved before anything retires");
    let complete = events_of(&rig, "recycle_complete", &fresh).await;
    assert_eq!(complete, [serde_json::json!({ "recycledFrom": old.id, "gen": 1, "reparentedWorkers": 1 })]);
    assert!(rig.store.session_has_successor(old.id.clone()).await.unwrap());
    rig.svc.inner.start.registry().get(&fresh).unwrap().mark_ready().await.unwrap();
    until("the predecessor's stop", || async { !alive(&rig, &old.id) }).await;
    until("the marker's clear", || marker_cleared(&rig)).await;
    assert!(rig.backend.fake.handle(0).unwrap().killed(), "the predecessor's engine was stopped hard");
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()));
    assert!(alive(&rig, &fresh), "the successor keeps running");
}

#[tokio::test]
async fn an_incomplete_handoff_halts_with_both_managers_live_the_marker_cleared_and_the_halt_event_filed() {
    let rig = rig_in("recycle-incomplete", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    rig.store.call(|conn| Ok(conn.execute_batch("DROP TABLE wakes")?)).await.unwrap();
    let halting = recycler(&rig);
    let recycled = halting.recycle_manager(&old.id, "the handoff").await.expect("a halt is an answer, not an error");
    assert_eq!(halting.settles_running(), 1, "one task runs: the halted watch");
    assert_eq!(recycled.halted_steps, Some(vec!["wakes".to_owned()]));
    let fresh = recycled.new_manager_session_id;
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()), "what did transfer stays on the successor");
    let complete = events_of(&rig, "recycle_complete", &fresh).await;
    assert_eq!(
        complete[0]["failedSteps"],
        serde_json::json!(["wakes"]),
        "reparentedWorkers is never read as 'no workers' without it (decision f1969787)"
    );
    let halted = events_of(&rig, "recycle_ownership_transfer_failed", &fresh).await;
    assert_eq!(
        halted,
        [serde_json::json!({
            "recycledFrom": old.id, "gen": 1, "failedSteps": ["wakes"], "strandedWorkerIds": [], "strandedQuestionIds": [], "strandedWakeIds": [],
            "failedMessageRefs": [], "pendingQueueCarrySkipped": false,
        })],
        "a stranded-id read that fails names none and never stops the event",
    );
    assert_eq!(
        halted_predecessor_of(&rig, &fresh).await.as_deref(),
        Some(old.id.as_str()),
        "the boot's halted reconcile keys on workerSessionId"
    );
    assert!(marker_cleared(&rig).await, "no settle will ever clear it");
    assert!(alive(&rig, &old.id) && alive(&rig, &fresh), "both managers are live");
    assert!(!rig.backend.fake.handle(0).unwrap().killed(), "the predecessor is never stopped");
}

#[tokio::test]
async fn a_halt_names_the_question_that_stayed_with_the_predecessor() {
    let rig = rig_in("recycle-incomplete-question", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    sql(
        &rig,
        &format!(
            "INSERT INTO questions (id, session_id, project_id, title, created_at) VALUES ('q1', '{}', 'p', 'a question', '2026-01-01T00:00:00.000Z');
             CREATE TRIGGER q_pinned BEFORE UPDATE ON questions BEGIN SELECT RAISE(ABORT, 'pinned'); END;",
            old.id
        ),
    )
    .await;
    let recycled = recycler(&rig).recycle_manager(&old.id, "the handoff").await.expect("a halt is an answer, not an error");
    assert_eq!(recycled.halted_steps, Some(vec!["questions".to_owned()]));
    let halted = events_of(&rig, "recycle_ownership_transfer_failed", &recycled.new_manager_session_id).await;
    assert_eq!(halted[0]["strandedQuestionIds"], serde_json::json!(["q1"]));
    assert_eq!(halted[0]["strandedWakeIds"], serde_json::json!([]), "only the failed step's own list is read");
    assert_eq!(halted[0]["strandedWorkerIds"], serde_json::json!([]));
}

#[tokio::test]
async fn a_parked_worker_rides_the_recycle_and_an_exited_unparked_one_stays() {
    let rig = rig_in("recycle-parked", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    // PLANTED: `wp` is exited with a `worker_parked` event (parked by design, still the manager's); `wx` is exited with none.
    sql(
        &rig,
        &format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, parent_session_id)
             VALUES ('wp', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{0}'),
                    ('wx', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{0}')",
            old.id
        ),
    )
    .await;
    let parked = loom_store::EventInput {
        manager_session_id: old.id.clone(),
        kind: "worker_parked".to_owned(),
        detail: serde_json::json!({}),
        worker_session_id: Some("wp".to_owned()),
        task_id: None,
    };
    rig.store.event_append(parked).await.unwrap();
    let fresh = recycler(&rig).recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    assert_eq!(
        get(&rig, "wp").await.parent_session_id.as_deref(),
        Some(fresh.as_str()),
        "the parked worker moves with the fleet (decision e6277d9c)"
    );
    assert_eq!(get(&rig, "wx").await.parent_session_id.as_deref(), Some(old.id.as_str()), "an exited worker that is not parked stays");
}

async fn halted_predecessor_of(rig: &Rig, fresh: &str) -> Option<String> {
    let fresh = fresh.to_owned();
    rig.store
        .call(move |conn| {
            Ok(conn.query_row(
                "SELECT worker_session_id FROM orchestration_events WHERE kind = 'recycle_ownership_transfer_failed' AND manager_session_id = ?1",
                [fresh],
                |r| r.get(0),
            )?)
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn a_successor_that_dies_before_ready_hands_the_fleet_back_and_is_retired() {
    let rig = rig_in("recycle-successor-dies", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let settling = recycler(&rig);
    let fresh = settling.recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()));
    rig.backend.fake.handle(1).unwrap().exit(1);
    // The settle's task has ended (the hand-back ran to its end and no finisher was left behind): the observable end, not an intermediate row.
    assert_eq!(settling.settles_running(), 1, "the settle is watching the successor");
    until("the settle's end", || async { settling.settles_running() == 0 }).await;
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(old.id.as_str()), "the fleet is back on the predecessor");
    assert!(marker_cleared(&rig).await);
    let recovered = events_of(&rig, "recycle_fleet_recovered", &old.id).await;
    assert_eq!(
        recovered,
        [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reparentedWorkers": 1, "predecessorStopping": false })]
    );
    let dead = get(&rig, &fresh).await;
    assert_eq!((dead.recycled_from, dead.archived_at.is_some(), dead.resumability.as_str()), (None, true, "dead"));
    assert!(alive(&rig, &old.id), "the predecessor was never stopped");
    assert_eq!(events_of(&rig, "recycle_successor_retired", &old.id).await.len(), 1);
    let nudge = format!(
        "[loom:recycle-failed] your successor {} died before becoming ready — your recycle did not take effect; your workers/wakes/questions/cap-queue/pending are back on you — re-read worker_list to continue.",
        &fresh[..8]
    );
    assert_eq!(
        queued_for(&rig, &old.id).await,
        [(nudge, "system".to_owned(), "warning".to_owned())],
        "exactly one hand-back nudge, whole text"
    );
}

#[tokio::test]
async fn a_hand_back_whose_durable_read_fails_files_no_recovery_and_no_nudge_but_still_clears_the_marker() {
    let rig = rig_in("recycle-handback-read-fails", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let recycling = recycler(&rig);
    recycling.recycle_manager(&old.id, "the handoff").await.unwrap();
    // The unresolved-queue read names this index, so the read fails; nothing else on the hand-back path reads through it.
    sql(&rig, "DROP INDEX idx_orch_events_delivered_msgid").await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    // The settle's own attempt has ended once the finisher it started has failed too: the claim cleared the marker before the steps (decision b9cb561b).
    until("the finisher's failed attempt", || async { recycling.finisher_failures() >= 1 }).await;
    assert!(marker_cleared(&rig).await);
    assert_eq!(
        get(&rig, "w1").await.parent_session_id.as_deref(),
        Some(old.id.as_str()),
        "the reparents before the read had run, as in TS (service.ts:18772-18793)"
    );
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "TS's read throws before the recovered event");
    let owner = old.id.clone();
    let nudges = rig
        .store
        .call(move |conn| {
            Ok(conn.query_row(
                "SELECT count(*) FROM orchestration_events WHERE kind = 'session_message_queued' AND worker_session_id = ?1",
                [owner],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(nudges, 0, "and before the nudge: no row was queued for the predecessor");
    recycling.stop().await;
}

const SHORT_TIMEOUT: [(&str, &str); 4] = [
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_FLUSH_DELAY_MS", "20"),
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS", "10"),
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS", "10"),
    ("LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS", "100"),
];

/// The unresolved queued messages held for `session`, as (text, sender, kind).
async fn queued_for(rig: &Rig, session: &str) -> Vec<(String, String, String)> {
    rig.nudges.idle().await;
    let rows = rig.store.queued_messages_unresolved_for_worker(session.to_owned()).await.unwrap();
    let text = |detail: &serde_json::Value, key: &str| detail[key].as_str().unwrap_or_default().to_owned();
    rows.iter().filter_map(|row| row.detail.as_ref()).map(|d| (text(d, "text"), text(d, "sender"), text(d, "kind"))).collect()
}

async fn question_state(rig: &Rig, id: &str) -> String {
    let id = id.to_owned();
    rig.store
        .call(move |conn| Ok(conn.query_row("SELECT state FROM questions WHERE id = ?1", [id], |r| r.get::<_, String>(0))?))
        .await
        .unwrap()
}

#[tokio::test]
async fn a_successor_that_never_confirms_raises_the_timeout_alert_and_a_late_ready_resolves_it_and_cancels_the_stale_question() {
    let rig = rig_in("recycle-timeout", &SHORT_TIMEOUT, false).await;
    let old = manager_with_worker(&rig).await;
    let fresh = recycler(&rig).recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    until("the timeout alert", || async { !events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty() }).await;
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts, [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "timeout" })], "raised once");
    let text = format!(
        "[loom:recycle-failed] your successor {} never confirmed reaching SessionStart within 0s of spawning — its fate is unknown and your fleet is still parented to it; Loom recorded this and is still watching. A human is alerted only if attention-push or an alertWebhook is configured for this event — check worker_list/its status yourself before assuming it is running normally.",
        &fresh[..8]
    );
    assert_eq!(queued_for(&rig, &old.id).await, [(text, "system".to_owned(), "warning".to_owned())], "the timeout nudge, whole text, once");
    // PLANTED: a pending request the predecessor filed after the alert, which told a human to stop the successor.
    sql(
        &rig,
        &format!(
            "INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('q9', '{}', 'p', 'stop the successor?', 'pending', '2999-01-01T00:00:00.000Z')",
            old.id
        ),
    )
    .await;
    rig.svc.inner.start.registry().get(&fresh).unwrap().mark_ready().await.unwrap();
    until("the resolved event", || async { !events_of(&rig, "recycle_fleet_resolved", &old.id).await.is_empty() }).await;
    assert_eq!(events_of(&rig, "recycle_fleet_resolved", &old.id).await, [serde_json::json!({ "successorId": fresh })]);
    until("the stale escalation question's cancel (decision 92c20eb9)", || async { question_state(&rig, "q9").await == "cancelled" }).await;
    until("the predecessor's stop", || async { !alive(&rig, &old.id) }).await;
}

/// A late ready resolves the unresolved alert the log holds for the successor, whatever its reason (decision db4b778c): the alert is PLANTED, since
/// the settle itself only ever raises a timeout one.
async fn a_late_ready_resolves_a_planted_alert(name: &str, alert: impl FnOnce(&str) -> serde_json::Value) {
    let rig = rig_in(name, &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let fresh = recycler(&rig).recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    let planted = loom_store::EventInput {
        manager_session_id: old.id.clone(),
        kind: "recycle_fleet_unresolved".to_owned(),
        detail: alert(&fresh),
        worker_session_id: None,
        task_id: None,
    };
    rig.store.event_append(planted).await.unwrap();
    sql(
        &rig,
        &format!(
            "INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('q9', '{}', 'p', 'stop the successor?', 'pending', '2999-01-01T00:00:00.000Z')",
            old.id
        ),
    )
    .await;
    rig.svc.inner.start.registry().get(&fresh).unwrap().mark_ready().await.unwrap();
    // The marker is cleared after the ready branch has finished, whether or not it resolved anything: the wait does not depend on the check.
    until("the marker's clear", || marker_cleared(&rig)).await;
    assert_eq!(events_of(&rig, "recycle_fleet_resolved", &old.id).await, [serde_json::json!({ "successorId": fresh })]);
    assert_eq!(question_state(&rig, "q9").await, "cancelled", "the question filed while the alert stood is cancelled (decision 92c20eb9)");
}

#[tokio::test]
async fn a_late_ready_resolves_a_halted_alert() {
    a_late_ready_resolves_a_planted_alert(
        "recycle-halted-alert",
        |fresh| serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "timeout", "halted": true }),
    )
    .await;
}

#[tokio::test]
async fn a_late_ready_resolves_a_non_timeout_alert() {
    a_late_ready_resolves_a_planted_alert(
        "recycle-other-reason-alert",
        |fresh| serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "successor-died" }),
    )
    .await;
}

#[tokio::test]
async fn when_both_managers_die_the_loss_is_filed_and_the_dead_successor_is_left_exactly_as_it_was() {
    let rig = rig_in("recycle-both-die", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let fresh = recycler(&rig).recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the unresolved event", || async { !events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty() }).await;
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts, [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": false, "reason": "successor-died" })]);
    until("the marker's clear", || marker_cleared(&rig)).await;
    let dead = get(&rig, &fresh).await;
    assert_eq!(
        (dead.recycled_from.as_deref(), dead.archived_at.is_some()),
        (Some(old.id.as_str()), false),
        "NEVER RESURRECT: the row is not unlinked or archived"
    );
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
}

mod halted;
