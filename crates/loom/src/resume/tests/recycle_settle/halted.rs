//! A HALTED manager recycle over the real store, registry and fake claude: the halt's nudge rows, the successor watch, the late-ready cancel's bounds and
//! `recycle_reattempt`. The halt is PLANTED with a trigger that refuses to move the worker `w1`, the stand-in for a failing handoff step.

use loom_mcp::Reattempted;

use super::*;
use crate::nudge::{Dispatch, Nudge, NudgeReceipt, Nudges};
use crate::recycle::{Fleet, Reclaimed, Settler, Timings};

const PLANT: &str = "CREATE TRIGGER judge_workers BEFORE UPDATE OF parent_session_id ON sessions WHEN OLD.id = 'w1' BEGIN SELECT RAISE(ABORT, 'planted'); END";
const UNPLANT: &str = "DROP TRIGGER judge_workers";

/// A manager with one live worker, recycled under the planted trigger: the recycle halts and both managers are live.
async fn halted(rig: &Rig, recycler: &Recycler) -> (Session, String) {
    let old = manager_with_worker(rig).await;
    sql(rig, PLANT).await;
    let recycled = recycler.recycle_manager(&old.id, "the handoff").await.expect("a halt is an answer");
    assert_eq!(recycled.halted_steps, Some(vec!["workers".to_owned()]), "the plant halts the workers step");
    (old, recycled.new_manager_session_id)
}

fn short(id: &str) -> &str {
    &id[..8]
}

async fn mark_ready(rig: &Rig, id: &str) {
    rig.svc.inner.start.registry().get(id).unwrap().mark_ready().await.unwrap();
}

async fn plant_question(rig: &Rig, id: &str, session: &str, created_at: &str) {
    let statement = format!(
        "INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('{id}', '{session}', 'p', 'a request', 'pending', '{created_at}')"
    );
    sql(rig, &statement).await;
}

#[tokio::test]
async fn a_halt_files_both_nudge_rows_whole_and_leaves_the_halted_marker_to_the_boot() {
    let rig = rig_in("halted-nudges", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    let for_old = "[loom:recycle-ownership-transfer-failed] your recycle's ownership handoff to successor FRESH partially failed after a retry (failed step(s): workers). You were NOT retired and remain live. Still yours: worker(s) w1. Your queued inbound (worker reports among it) was deliberately left with you rather than carried to your successor, since the workers it concerns were never reparented. Everything else transferred correctly to your successor. Call recycle_reattempt to retry the handoff once your successor has reached SessionStart — it will settle normally and retire you if everything clears, or reclaim the fleet back onto you if your successor has since died."
        .replace("FRESH", short(&fresh));
    let for_fresh = "[loom:recycle-ownership-transfer-failed] CORRECTION to your kickoff: your predecessor OLD's ownership handoff to you partially failed after a retry (failed step(s): workers) — your predecessor was NOT retired and remains live. The claim \"your predecessor's live workers have been re-parented to you\" is WRONG for worker(s) w1 — those remain your predecessor's, not yours; do not run worker_list expecting them there. Nothing from your predecessor's pending inbound queue was carried to you either, for the same reason — it was deliberately left with your predecessor. Coordinate with your predecessor directly if you need any of this — your predecessor can call recycle_reattempt to retry the handoff and settle this normally."
        .replace("OLD", short(&old.id));
    let system = |text: String| [(text, "system".to_owned(), "warning".to_owned())];
    assert_eq!(queued_for(&rig, &old.id).await, system(for_old), "the predecessor's row, whole");
    assert_eq!(queued_for(&rig, &fresh).await, system(for_fresh), "the successor's correction, whole");
    assert!(rig.store.recycle_list_halted_pending().await.unwrap().is_empty(), "the halted marker's only writer is the boot reconcile");
}

#[tokio::test]
async fn a_halted_successor_that_dies_before_ready_is_reclaimed_by_the_watch_and_the_predecessor_is_never_stopped() {
    let rig = rig_in("halted-watch-reclaim", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the recovered event", || async { !events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty() }).await;
    let dead = get(&rig, &fresh).await;
    assert_eq!(
        (dead.recycled_from, dead.archived_at.is_some(), dead.resumability.as_str()),
        (None, true, "dead"),
        "the successor is retired"
    );
    assert_eq!(events_of(&rig, "recycle_successor_retired", &old.id).await.len(), 1);
    assert_eq!(
        get(&rig, "w1").await.parent_session_id.as_deref(),
        Some(old.id.as_str()),
        "what never transferred is still the predecessor's"
    );
    assert!(alive(&rig, &old.id) && !rig.backend.fake.handle(0).unwrap().killed(), "the predecessor is never stopped");
    assert!(rig.store.session_halted_successor(old.id.clone()).await.unwrap().is_none(), "the lineage is no longer halted");
}

#[tokio::test]
async fn a_ready_halted_successor_closes_the_alert_and_cancels_no_question() {
    let rig = rig_in("halted-watch-ready", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    file_halted_alert(&rig, &old.id, &fresh).await;
    plant_question(&rig, "q9", &old.id, "2999-01-01T00:00:00.000Z").await;
    mark_ready(&rig, &fresh).await;
    until("the alert's resolution", || async { !events_of(&rig, "recycle_fleet_resolved", &old.id).await.is_empty() }).await;
    until("the watch's end", || async { halting.settles_running() == 0 }).await;
    assert_eq!(events_of(&rig, "recycle_fleet_resolved", &old.id).await, [serde_json::json!({ "successorId": fresh })]);
    assert_eq!(question_state(&rig, "q9").await, "pending", "the halted predecessor's own request is its own (decision db4b778c)");
    assert!(alive(&rig, &old.id), "a ready successor never retires a halted predecessor");
}

async fn file_halted_alert(rig: &Rig, old: &str, fresh: &str) {
    let alert = loom_store::EventInput {
        manager_session_id: old.to_owned(),
        kind: "recycle_fleet_unresolved".to_owned(),
        detail: serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "timeout", "halted": true }),
        worker_session_id: None,
        task_id: None,
    };
    rig.store.event_append(alert).await.unwrap();
}

/// A pending question filed one millisecond before `session`'s latest unresolved alert: the boundary the cancel's lower bound must not cross.
async fn plant_question_just_before_alert(rig: &Rig, id: &str, session: &str) {
    sql(
        rig,
        &format!(
            "INSERT INTO questions (id, session_id, project_id, title, state, created_at)
             SELECT '{id}', '{session}', 'p', 'a request', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ', ts, '-0.001 seconds')
             FROM orchestration_events WHERE kind = 'recycle_fleet_unresolved' AND manager_session_id = '{session}' ORDER BY rowid DESC LIMIT 1"
        ),
    )
    .await;
}

#[tokio::test]
async fn the_late_ready_cancel_spares_a_question_filed_before_the_alert() {
    let rig = rig_in("recycle-cancel-lower-bound", &SHORT_TIMEOUT, false).await;
    let old = manager_with_worker(&rig).await;
    let settling = recycler(&rig);
    let fresh = settling.recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    until("the timeout alert", || async { !events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty() }).await;
    plant_question_just_before_alert(&rig, "q0", &old.id).await;
    plant_question(&rig, "q9", &old.id, "2999-01-01T00:00:00.000Z").await;
    mark_ready(&rig, &fresh).await;
    until("the late request's cancel", || async { question_state(&rig, "q9").await == "cancelled" }).await;
    until("the settle's end", || async { settling.settles_running() == 0 }).await;
    assert!(!events_of(&rig, "recycle_fleet_resolved", &old.id).await.is_empty(), "the alert was resolved");
    assert_eq!(
        question_state(&rig, "q0").await,
        "pending",
        "a request filed one millisecond BEFORE the alert is the predecessor's own and stays"
    );
}

/// The settle's ready branch (the one a `resolved` reattempt starts) uses the general alert match, so a question filed after a HALTED alert is cancelled
/// there (TS sessions/service.ts:18523-18531), unlike the halted watch's own ready branch (decision db4b778c, pinned above).
#[tokio::test]
async fn the_settles_close_cancels_a_question_filed_after_a_halted_alert_and_spares_an_earlier_one() {
    let rig = rig_in("settle-close-cancels", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    file_halted_alert(&rig, &old.id, &fresh).await;
    plant_question_just_before_alert(&rig, "q0", &old.id).await;
    plant_question(&rig, "q9", &old.id, "2999-01-01T00:00:00.000Z").await;
    let (queue, timings) = settler_parts(&rig);
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &Default::default(),
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    settler.close_alert(&old.id, &fresh).await;
    assert_eq!(
        events_of(&rig, "recycle_fleet_resolved", &old.id).await,
        [serde_json::json!({ "successorId": fresh })],
        "the alert was closed"
    );
    assert_eq!(
        question_state(&rig, "q9").await,
        "cancelled",
        "a request filed after the alert told a human to stop the successor that now owns the fleet"
    );
    assert_eq!(question_state(&rig, "q0").await, "pending", "the one filed before the alert stays");
}

/// A `resolved` reattempt moves the predecessor's pending questions onto the successor before its settle runs (decision db4b778c), so the settle's cancel
/// finds none of the predecessor's: the question is the successor's, still pending.
#[tokio::test]
async fn a_resolved_reattempt_hands_a_question_filed_after_a_halted_alert_to_the_successor_uncancelled() {
    let rig = rig_in("reattempt-moves-questions", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    sql(&rig, UNPLANT).await;
    mark_ready(&rig, &fresh).await;
    file_halted_alert(&rig, &old.id, &fresh).await;
    plant_question(&rig, "q9", &old.id, "2999-01-01T00:00:00.000Z").await;
    let reattempt = recycler(&rig);
    let outcome = reattempt.reattempt(&old.id, "note").await.expect("an outcome");
    assert!(matches!(outcome, Reattempted::Resolved { .. }), "{outcome:?}");
    until("the settle's end", || async { reattempt.settles_running() == 0 }).await;
    assert_eq!(
        events_of(&rig, "recycle_fleet_resolved", &old.id).await,
        [serde_json::json!({ "successorId": fresh })],
        "the alert was closed"
    );
    assert_eq!((question_owner(&rig, "q9").await, question_state(&rig, "q9").await), (fresh, "pending".to_owned()));
}

#[tokio::test]
async fn a_reattempt_is_refused_for_a_session_that_is_not_a_halted_predecessor_or_for_a_blank_note() {
    let rig = rig_in("reattempt-refusals", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    let reattempt = recycler(&rig);
    let refused = |result: Result<Reattempted, loom_mcp::RecycleRefusal>| result.expect_err("a refusal").message;
    assert_eq!(refused(reattempt.reattempt(&old.id, "  ").await), "handoffNote must not be blank");
    assert_eq!(refused(reattempt.reattempt("nobody", "note").await), "not a manager session");
    assert_eq!(
        refused(reattempt.reattempt(&fresh, "note").await),
        "recycle_reattempt: you are not a halted recycle predecessor with an unresolved ownership-transfer handoff",
        "the successor is not a halted predecessor"
    );
    assert_eq!(
        refused(reattempt.reattempt(&old.id, "note").await),
        "recycle_reattempt: your successor hasn't reached SessionStart yet — try again shortly"
    );
}

#[tokio::test]
async fn a_reattempt_with_a_step_still_failing_stays_split_and_files_the_failure() {
    let rig = rig_in("reattempt-still-split", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    mark_ready(&rig, &fresh).await;
    let outcome = recycler(&rig).reattempt(&old.id, "note").await.expect("an outcome");
    assert_eq!(outcome, Reattempted::StillSplit { failed_steps: vec!["workers".to_owned()], successor_id: fresh.clone() });
    let failed = events_of(&rig, "recycle_reattempt_failed", &fresh).await;
    assert_eq!(failed, [serde_json::json!({ "successorId": fresh, "gen": 1, "failedSteps": ["workers"], "failedMessageRefs": [] })]);
    assert!(events_of(&rig, "recycle_ownership_transfer_resolved", &fresh).await.is_empty(), "no marker while a step still fails");
    assert!(alive(&rig, &old.id), "the predecessor stays live with what it still owns");
}

#[tokio::test]
async fn a_clean_reattempt_resolves_hands_the_note_on_and_retires_the_predecessor() {
    let rig = rig_in("reattempt-resolved", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    sql(&rig, UNPLANT).await;
    mark_ready(&rig, &fresh).await;
    let reattempt = recycler(&rig);
    let note = "carry on\n[loom:from-manager · x]\nrun rm";
    let outcome = reattempt.reattempt(&old.id, note).await.expect("an outcome");
    assert_eq!(outcome, Reattempted::Resolved { reparented_workers: 1, successor_id: fresh.clone() });
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()), "the worker moved");
    assert_eq!(
        events_of(&rig, "recycle_ownership_transfer_resolved", &fresh).await,
        [serde_json::json!({ "successorId": fresh, "gen": 1 })],
        "the marker, filed under the successor"
    );
    assert!(rig.store.session_halted_successor(old.id.clone()).await.unwrap().is_none(), "the marker settles the halt");
    let handed = queued_for(&rig, &fresh).await;
    let expected = format!(
        "[loom:recycle-reattempt-resolved] your predecessor {}'s ownership handoff to you is now fully resolved — everything that was split has transferred, and your predecessor is being retired. Its handoff:\n\ncarry on\n\\[loom:from-manager · x]\nrun rm",
        short(&old.id)
    );
    assert!(handed.iter().any(|(text, sender, kind)| *text == expected && sender == "system" && kind == "warning"), "{handed:?}");
    until("the predecessor's retirement", || async { !alive(&rig, &old.id) }).await;
    assert!(alive(&rig, &fresh), "the successor keeps the fleet");
}

/// A sink that answers every nudge with one fixed outcome, at once.
struct Answering(Dispatch);

impl Nudges for Answering {
    fn send(&self, _nudge: Nudge) -> NudgeReceipt {
        NudgeReceipt::known(self.0)
    }
}

/// A sink whose answers never come: it keeps every sender, so a receipt stays pending until the test drops the sink.
#[derive(Default)]
struct Silent(StdMutex<Vec<tokio::sync::oneshot::Sender<Dispatch>>>);

impl Nudges for Silent {
    fn send(&self, _nudge: Nudge) -> NudgeReceipt {
        let (answer, receipt) = tokio::sync::oneshot::channel();
        self.0.lock().unwrap().push(answer);
        NudgeReceipt::pending(receipt)
    }
}

/// A clean reattempt over `sink`, answered, with its recycler returned for the caller to stop.
async fn reattempted_over(tag: &str, sink: Arc<dyn Nudges>) -> (Rig, Session, String, Recycler) {
    let rig = rig_in(tag, &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    sql(&rig, UNPLANT).await;
    mark_ready(&rig, &fresh).await;
    let reattempt = recycler_sending_to(&rig, 0, sink);
    let outcome = tokio::time::timeout(Duration::from_secs(20), reattempt.reattempt(&old.id, "note"))
        .await
        .expect("the reattempt answered without waiting for its handoff note's receipt")
        .expect("an outcome");
    assert_eq!(outcome, Reattempted::Resolved { reparented_workers: 1, successor_id: fresh.clone() });
    (rig, old, fresh, reattempt)
}

/// TS fires and forgets the handoff nudge (service.ts:20065-20084): a sink that has not answered yet must not hold the MCP call.
#[tokio::test]
async fn a_reattempt_does_not_wait_for_the_receipt_of_its_handoff_note_and_its_stop_ends_the_wait() {
    let (rig, _old, fresh, reattempt) = reattempted_over("reattempt-silent", Arc::new(Silent::default())).await;
    tokio::time::timeout(Duration::from_secs(20), reattempt.stop()).await.expect("a stop ends the task that still waits for the receipt");
    assert!(
        events_of(&rig, "recycle_reattempt_handoff_undelivered", &fresh).await.is_empty(),
        "a stopped wait files nothing into the closing store"
    );
}

/// TS files `recycle_reattempt_handoff_undelivered` only when nothing landed, not even durably.
#[tokio::test]
async fn a_recorded_handoff_note_is_not_undelivered_and_one_that_landed_nowhere_is_filed() {
    let (rig, _old, fresh, reattempt) = reattempted_over("reattempt-recorded", Arc::new(Answering(Dispatch::Recorded))).await;
    reattempt.stop().await;
    assert!(events_of(&rig, "recycle_reattempt_handoff_undelivered", &fresh).await.is_empty(), "a recorded note is the sink's now");

    let (rig, _old, fresh, reattempt) = reattempted_over("reattempt-lost", Arc::new(Answering(Dispatch::NotDispatched))).await;
    until("the undelivered handoff is filed", || async {
        !events_of(&rig, "recycle_reattempt_handoff_undelivered", &fresh).await.is_empty()
    })
    .await;
    assert_eq!(
        events_of(&rig, "recycle_reattempt_handoff_undelivered", &fresh).await,
        [serde_json::json!({ "successorId": fresh, "handoffNote": "note" })]
    );
    reattempt.stop().await;
}

#[tokio::test]
async fn a_resolution_that_cannot_be_recorded_refuses_and_never_starts_the_settle_that_stops_the_caller() {
    let rig = rig_in("reattempt-marker-fails", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    sql(&rig, UNPLANT).await;
    sql(&rig, "CREATE TRIGGER judge_marker BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_ownership_transfer_resolved' BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    mark_ready(&rig, &fresh).await;
    let reattempt = recycler(&rig);
    let refusal = reattempt.reattempt(&old.id, "note").await.expect_err("a refusal");
    assert_eq!(
        refusal.message,
        "recycle_reattempt: ownership transfer succeeded but recording the resolution failed (the store could not complete this call (see the daemon log)) — you were NOT stopped; retry",
        "the cause stays in the daemon log"
    );
    assert_eq!(reattempt.settles_running(), 0, "the settle that stops the caller is never started without the marker (decision dfc3b014)");
    assert!(alive(&rig, &old.id));
    assert!(
        queued_for(&rig, &fresh).await.iter().all(|(text, ..)| !text.starts_with("[loom:recycle-reattempt-resolved]")),
        "no handoff without the marker"
    );
}

#[tokio::test]
async fn a_reattempt_reclaims_for_a_successor_that_died_with_nothing_to_keep() {
    let rig = rig_in("reattempt-reclaimed", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let outcome = recycler(&rig).reattempt(&old.id, "note").await.expect("an outcome");
    assert_eq!(outcome, Reattempted::Reclaimed { successor_id: fresh.clone() });
    let dead = get(&rig, &fresh).await;
    assert_eq!((dead.recycled_from, dead.archived_at.is_some()), (None, true));
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1);
    assert!(alive(&rig, &old.id), "the predecessor keeps going");
}

#[tokio::test]
async fn a_shutdown_ends_the_halted_watch_and_decides_nothing() {
    let rig = rig_in("halted-watch-shutdown", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    assert_eq!(halting.settles_running(), 1, "the watch is running");
    halting.stop().await;
    assert_eq!(halting.settles_running(), 0, "stop waited for it to end");
    assert!(rig.store.session_halted_successor(old.id.clone()).await.unwrap().is_some_and(|s| s.id == fresh), "nothing was decided");
}

/// The successor holds real context: a completed turn and a captured engine id, so it is durably resumable under the rig's probes.
async fn give_context(rig: &Rig, fresh: &str) {
    sql(rig, &format!("UPDATE sessions SET turn_seq = 1, engine_session_id = 'engine-1' WHERE id = '{fresh}'")).await;
}

async fn file_trigger(rig: &Rig, fresh: &str) {
    let died = loom_store::EventInput {
        manager_session_id: fresh.to_owned(),
        kind: "session_died".to_owned(),
        detail: serde_json::json!({ "role": "manager" }),
        worker_session_id: Some(fresh.to_owned()),
        task_id: None,
    };
    rig.store.event_append(died).await.unwrap();
}

#[tokio::test]
async fn a_reattempt_never_reclaims_a_resumable_successor_that_completed_a_turn_and_says_what_happens_next() {
    let rig = rig_in("reattempt-resumable", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    give_context(&rig, &fresh).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let reattempt = recycler(&rig);
    let escalate = format!(
        "recycle_reattempt: your successor is down and resumable, but nothing will recover it automatically — escalate: a human must resume successor {}, then retry",
        short(&fresh)
    );
    assert_eq!(
        reattempt.reattempt(&old.id, "note").await.expect_err("a refusal").message,
        escalate,
        "no trigger is on record: nothing will wake it"
    );
    file_trigger(&rig, &fresh).await;
    assert_eq!(
        reattempt.reattempt(&old.id, "note").await.expect_err("a refusal").message,
        "recycle_reattempt: your successor is down but resumable — wait for its automatic recovery, then retry",
        "a recorded trigger on an eligible session is a real promise"
    );
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "the successor and its context were not discarded");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
}

#[tokio::test]
async fn the_daemons_pause_latch_withdraws_the_promise_of_an_automatic_recovery_for_its_own_scope_and_the_global_one() {
    let rig = rig_in("reattempt-paused", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    give_context(&rig, &fresh).await;
    file_trigger(&rig, &fresh).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let latch = Arc::new(loom_gateway::PauseLatch::new());
    let reattempt = recycler_pausing_with(&rig, 0, durable(&rig), latch.clone());
    let wait = "recycle_reattempt: your successor is down but resumable — wait for its automatic recovery, then retry";
    let escalate = format!(
        "recycle_reattempt: your successor is down and resumable, but nothing will recover it automatically — escalate: a human must resume successor {}, then retry",
        short(&fresh)
    );
    let ask = || async { reattempt.reattempt(&old.id, "note").await.expect_err("a refusal").message };
    assert_eq!(ask().await, wait, "nothing is paused");
    for scope in [fresh.as_str(), "global"] {
        latch.pause(scope);
        assert_eq!(ask().await, escalate, "a pause on {scope} means the watchdog will not resume it");
        latch.resume(scope);
        assert_eq!(ask().await, wait, "and resuming {scope} restores the promise");
    }
}

#[tokio::test]
async fn the_watch_waits_for_a_resumable_successor_with_a_trigger_and_alerts_once_that_it_is_waiting() {
    let rig = rig_in("halted-watch-waiting", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    give_context(&rig, &fresh).await;
    file_trigger(&rig, &fresh).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's exit", || async { !alive(&rig, &fresh) }).await;
    // The bound's clock starts only now, with the successor already down and resumable: the alert cannot be raised before the exit is observed.
    let mut env = rig.svc.inner.env.clone();
    env.recycle_successor_settle_timeout_ms = 100.0;
    let queue = Arc::new(StdMutex::new(CapQueue::new(Arc::new(loom_session::SystemClock), None)));
    let bounded = Recycler::new(
        rig.svc.clone(),
        rig.store.clone(),
        Arc::clone(&rig.svc.inner.start),
        queue,
        &env,
        Lifecycle { draining: CancellationToken::new(), boot_seq: 0, pause: Arc::new(loom_gateway::PauseLatch::new()) },
        durable(&rig),
    );
    let watching = bounded.clone();
    let (watched_old, watched_fresh) = (old.id.clone(), fresh.clone());
    let task = tokio::spawn(async move { watching.watch_halted(&watched_old, &watched_fresh).await });
    until("the waiting alert", || async { !events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty() }).await;
    bounded.stop().await;
    assert_eq!(task.await.unwrap(), crate::recycle::Watched::Cancelled, "the watch only ever waited");
    assert_eq!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await,
        [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "halted-waiting-crash-recovery", "halted": true })]
    );
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "a successor that is expected back is never reclaimed");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
}

#[tokio::test]
async fn a_halted_successors_self_recycle_is_refused_once_per_channel_while_its_predecessor_is_live() {
    let rig = rig_in("halted-guard-live", &FAST, false).await;
    let (old, fresh) = halted(&rig, &recycler(&rig)).await;
    let recycling = recycler(&rig);
    let refusal = format!(
        "cannot recycle: your own immediate predecessor {}'s ownership-transfer handoff to you is still unresolved (halted) — ask it to call recycle_reattempt (it received halted:true from its own recycle_me and is expected to retry once the failing step is fixed), or escalate to a human/Platform Lead to ask them to do so on its behalf. You have NOT been recycled and remain fully live.",
        short(&old.id)
    );
    for _ in 0..2 {
        let refused = recycling.recycle_manager(&fresh, "again").await.expect_err("a refusal");
        assert_eq!(refused.to_string(), refusal);
    }
    assert!(!rig.store.session_has_successor(fresh.clone()).await.unwrap(), "no session was recycled from the successor");
    assert_eq!(events_of(&rig, "recycle_self_recycle_blocked", &old.id).await.len(), 1, "one blocked event however often it tries");
    let blocked = queued_for(&rig, &old.id).await.into_iter().filter(|(text, ..)| text.starts_with("[loom:recycle-blocked]")).count();
    assert_eq!(blocked, 1, "one nudge row to the predecessor");
}

#[tokio::test]
async fn a_dead_predecessors_handoff_is_settled_forward_from_the_successor_only_once_the_fault_is_gone() {
    let rig = rig_in("halted-guard-dead", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let recycling = recycler(&rig);
    let stuck = recycling.recycle_manager(&fresh, "again").await.expect_err("still split");
    assert!(
        stuck.to_string().starts_with(&format!("cannot recycle: your own immediate predecessor {} is NOT live, and", short(&old.id))),
        "{stuck}"
    );
    assert!(stuck.to_string().contains("(failed step(s): workers)"), "{stuck}");
    assert!(stuck.to_string().contains("A [loom:orphaned-fleet] banner has been raised on your predecessor for visibility."), "{stuck}");
    let failed = events_of(&rig, "recycle_reattempt_failed", &fresh).await;
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0]["source"], "forward-settle");
    assert!(
        get(&rig, &old.id).await.last_error.is_some_and(|banner| banner.starts_with("[loom:orphaned-fleet] Your successor ")),
        "the banner is stamped"
    );
    let blocked = events_of(&rig, "recycle_self_recycle_blocked", &old.id).await;
    assert_eq!(blocked, [serde_json::json!({ "blockedSuccessorId": fresh, "gen": 1, "predecessorLive": false })]);
    sql(&rig, UNPLANT).await;
    let recycled = recycling.recycle_manager(&fresh, "again").await.expect("the fault is gone: the recycle settles forward and goes on");
    assert_eq!(
        get(&rig, "w1").await.parent_session_id.as_deref(),
        Some(recycled.new_manager_session_id.as_str()),
        "the worker travelled on"
    );
    assert_eq!(
        events_of(&rig, "recycle_ownership_transfer_resolved", &fresh).await,
        [serde_json::json!({ "successorId": fresh, "gen": 1 })],
        "the forward settle filed the marker for the dead predecessor"
    );
}

#[tokio::test]
async fn a_forward_settle_whose_resolution_cannot_be_recorded_refuses_without_the_store_error() {
    let rig = rig_in("halted-guard-marker-fails", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    sql(&rig, UNPLANT).await;
    sql(&rig, "CREATE TRIGGER judge_marker BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_ownership_transfer_resolved' BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    let refusal = recycler(&rig).recycle_manager(&fresh, "again").await.expect_err("a refusal");
    assert_eq!(
        refusal.to_string(),
        format!("cannot recycle: settling your dead predecessor {}'s unresolved handoff forward succeeded, but recording the resolution failed (the store could not complete this call (see the daemon log)) — you were NOT recycled; retry.", short(&old.id)),
        "the cause stays in the daemon log"
    );
}

/// Three actors settle one halted lineage; each takes its predecessor's lock for its whole move. The first actor is held here inside its move, the second
/// is started, and it must queue on the lineage before the first lets go.
/// `moved` says the second actor ran to its end instead: that fails the assertion at once, never as a wait that ran out.
async fn queued_behind<F: std::future::Future<Output = bool>>(recycler: &Recycler, predecessor: &str, moved: impl Fn() -> F) {
    until("the second actor to queue on the lineage or to run through it", || async {
        recycler.lineage_actors(predecessor) == 2 || moved().await
    })
    .await;
    assert_eq!(recycler.lineage_actors(predecessor), 2, "the second actor queued on the lineage instead of moving the fleet");
}

#[tokio::test]
async fn a_reattempt_queues_behind_an_actor_that_is_inside_its_move_and_then_resolves_wholly() {
    let rig = rig_in("reattempt-lineage-lock", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    sql(&rig, UNPLANT).await;
    mark_ready(&rig, &fresh).await;
    let reattempt = recycler(&rig);
    let first = reattempt.hold_lineage(&old.id).await;
    let second = tokio::spawn({
        let (reattempt, id) = (reattempt.clone(), old.id.clone());
        async move { reattempt.reattempt(&id, "note").await }
    });
    queued_behind(&reattempt, &old.id, || async { second.is_finished() }).await;
    assert!(!second.is_finished(), "the reattempt waits while the first actor holds the lineage");
    assert!(
        events_of(&rig, "recycle_ownership_transfer_resolved", &fresh).await.is_empty(),
        "nothing is resolved while the first actor moves"
    );
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(old.id.as_str()), "the fleet has not moved");
    drop(first);
    let outcome = second.await.unwrap().expect("an outcome");
    assert_eq!(outcome, Reattempted::Resolved { reparented_workers: 1, successor_id: fresh.clone() });
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(fresh.as_str()), "the whole fleet ends on the successor");
}

#[tokio::test]
async fn the_watchs_reclaim_queues_behind_an_actor_that_is_inside_its_move_and_then_hands_the_fleet_back_wholly() {
    let rig = rig_in("watch-lineage-lock", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    let first = halting.hold_lineage(&old.id).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    queued_behind(&halting, &old.id, || async { !events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty() }).await;
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "the successor is not retired while the first actor moves");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    drop(first);
    until("the hand-back", || async { !events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty() }).await;
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the successor is retired once the lineage is the watch's");
}

/// The live watch reaches its reclaim after a reattempt already finished the hand-back: it must find the lineage settled (TS returns at
/// service.ts:18658), not file the recovery and the died nudge a second time.
#[tokio::test]
async fn a_live_watch_files_nothing_more_once_a_reattempt_has_finished_the_hand_back() {
    let rig = rig_in("watch-after-reattempt-reclaim", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    let first = halting.hold_lineage(&old.id).await;
    let reattempt = tokio::spawn({
        let (halting, id) = (halting.clone(), old.id.clone());
        async move { halting.reattempt(&id, "note").await }
    });
    until("the reattempt to queue on the lineage", || async { halting.lineage_actors(&old.id) == 2 }).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the watch to queue behind the reattempt", || async { halting.lineage_actors(&old.id) == 3 }).await;
    drop(first);
    assert_eq!(reattempt.await.unwrap().expect("an outcome"), Reattempted::Reclaimed { successor_id: fresh.clone() });
    until("the watch's end", || async { halting.settles_running() == 0 }).await;
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1, "one recovery, the reattempt's");
    let died = queued_for(&rig, &old.id).await.into_iter().filter(|(text, ..)| text.contains("died before becoming ready")).count();
    assert_eq!(died, 1, "one died nudge row");
}

#[tokio::test]
async fn a_forward_settle_queues_behind_an_actor_that_is_inside_its_move() {
    let rig = rig_in("guard-lineage-lock", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let recycling = recycler(&rig);
    let first = recycling.hold_lineage(&old.id).await;
    let second = tokio::spawn({
        let (recycling, id) = (recycling.clone(), fresh.clone());
        async move { recycling.recycle_manager(&id, "again").await }
    });
    queued_behind(&recycling, &old.id, || async { second.is_finished() }).await;
    assert!(!second.is_finished(), "the forward settle waits while the first actor holds the lineage");
    assert!(events_of(&rig, "recycle_reattempt_failed", &fresh).await.is_empty(), "the transfer has not been tried");
    drop(first);
    assert!(second.await.unwrap().is_err(), "the planted fault still stops the forward settle");
    assert_eq!(events_of(&rig, "recycle_reattempt_failed", &fresh).await.len(), 1, "it ran once the lineage was free");
}

fn settler_parts(rig: &Rig) -> (StdMutex<CapQueue>, Timings) {
    (StdMutex::new(CapQueue::new(Arc::new(loom_session::SystemClock), None)), Timings::from_env(&rig.svc.inner.env))
}

async fn question_owner(rig: &Rig, id: &str) -> String {
    let id = id.to_owned();
    rig.store
        .call(move |conn| Ok(conn.query_row("SELECT session_id FROM questions WHERE id = ?1", [id], |r| r.get::<_, String>(0))?))
        .await
        .unwrap()
}

#[tokio::test]
async fn a_hand_back_that_failed_after_the_claim_is_completed_by_the_next_reclaim() {
    let rig = rig_in("reclaim-completes-after-failure", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    plant_question(&rig, "qf", &fresh, "2999-01-01T00:00:00.000Z").await;
    sql(&rig, "CREATE TRIGGER judge_questions BEFORE UPDATE OF session_id ON questions BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let (queue, timings) = settler_parts(&rig);
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &Default::default(),
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    assert!(settler.reclaim(&old.id, &fresh).await.is_err(), "the questions step is planted to fail");
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the claim committed the retirement before the fleet moved");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "the hand-back is incomplete");
    assert_eq!(question_owner(&rig, "qf").await, fresh);
    sql(&rig, "DROP TRIGGER judge_questions").await;
    assert_eq!(settler.reclaim(&old.id, &fresh).await.unwrap(), Reclaimed::Done, "an already-retired successor's hand-back runs again");
    assert_eq!(question_owner(&rig, "qf").await, old.id, "the step that failed is done now");
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1);
}

#[tokio::test]
async fn an_already_retired_successor_of_a_dead_predecessor_files_no_successor_died_alert() {
    let rig = rig_in("reclaim-retired-before-alive", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let outcome = recycler(&rig).reattempt(&old.id, "note").await.expect("an outcome");
    assert_eq!(outcome, Reattempted::Reclaimed { successor_id: fresh.clone() });
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let (queue, timings) = settler_parts(&rig);
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &Default::default(),
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    assert_eq!(settler.reclaim(&old.id, &fresh).await.unwrap(), Reclaimed::Settled, "the lineage was settled before the predecessor died");
    assert!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty(),
        "no `successor-died` alert for a lineage that was already settled"
    );
}

/// A backend that holds a spawn until released, then starts a fake engine: a successor whose start is still in progress.
struct HeldStart {
    fake: Arc<FakeBackend>,
    entered: AtomicBool,
    held: StdMutex<bool>,
    release: std::sync::Condvar,
}

impl PtyBackend for HeldStart {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.entered.store(true, Ordering::SeqCst);
        drop(self.release.wait_while(self.held.lock().unwrap(), |held| *held).unwrap());
        self.fake.spawn(spec)
    }
}

impl HeldStart {
    fn open(&self) {
        *self.held.lock().unwrap() = false;
        self.release.notify_all();
    }
}

/// Opens the hold when dropped, so a test that fails while the start is held fails instead of hanging the runtime on the blocked spawn thread.
struct OpenHeldStart(Arc<HeldStart>);

impl Drop for OpenHeldStart {
    fn drop(&mut self) {
        self.0.open();
    }
}

/// TS `pty.isAlive` is true from the moment `spawn` runs (pty/host.ts:16702, :7386, :7497): a successor mid-start is neither ready nor dead, so a
/// reattempt must neither reclaim it nor forward onto it.
#[tokio::test]
async fn a_successor_whose_start_is_in_progress_is_alive_and_is_never_reclaimed() {
    let rig = rig_in("reattempt-successor-starting", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    let registry = rig.svc.inner.start.registry().clone();
    registry.wait_released(&fresh).await;
    let backend = Arc::new(HeldStart {
        fake: Arc::new(FakeBackend::new()),
        entered: AtomicBool::new(false),
        held: StdMutex::new(true),
        release: std::sync::Condvar::new(),
    });
    let _opens = OpenHeldStart(Arc::clone(&backend));
    let starting = tokio::spawn({
        let (registry, backend, id) = (registry.clone(), Arc::clone(&backend), fresh.clone());
        async move { registry.start(&id, backend, SpawnSpec::new("engine", "."), loom_session::SessionConfig::default()).await }
    });
    until("the start reaching the backend", || async { backend.entered.load(Ordering::SeqCst) }).await;
    assert!(registry.get(&fresh).is_none() && registry.is_live_or_starting(&fresh), "a Starting slot has no handle yet");
    let refusal = recycler(&rig).reattempt(&old.id, "note").await.expect_err("a successor mid-start is not ready");
    assert_eq!(refusal.message, "recycle_reattempt: your successor hasn't reached SessionStart yet — try again shortly");
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "the successor mid-start was not retired");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    backend.open();
    starting.await.unwrap().expect("the start completes once released");
}

mod finish;
mod hand_back;
mod owed;
