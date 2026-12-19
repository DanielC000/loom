//! The finish of a hand-back a reclaim claim retired and nothing completed (card b9cb561b): the boot, a `recycle_reattempt`, and the background finisher a
//! failed claimer starts. The claim's retirement commits before the hand-back's steps, so the hand-back is made to fail AFTER it with a trigger that refuses
//! the questions step (the stand-in for a store fault, a stop or a crash between the claim and `recycle_fleet_recovered`).
//! Every "exactly once" is asserted over an observable end: the tracked tasks have all ended (`settles_running() == 0`), so a second copy of the finish has
//! already run to its end and filed what it was going to file by the time the counts are read.

use loom_mcp::STORE_FAULT;

use super::hand_back::died_nudges;
use super::*;

const PLANT_QUESTIONS: &str =
    "CREATE TRIGGER judge_questions BEFORE UPDATE OF session_id ON questions BEGIN SELECT RAISE(ABORT, 'planted'); END";
pub(super) const UNPLANT_QUESTIONS: &str = "DROP TRIGGER judge_questions";
/// Refuses the retirement marker, so a claim cannot commit.
const PLANT_RETIREMENT: &str = "CREATE TRIGGER judge_retired BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_successor_retired' BEGIN SELECT RAISE(ABORT, 'planted'); END";

/// Parks a worker: its latest park is newer than any unpark or retirement.
async fn park(rig: &Rig, worker: &str) {
    let parked = loom_store::EventInput {
        manager_session_id: "mgr".to_owned(),
        worker_session_id: Some(worker.to_owned()),
        kind: "worker_parked".to_owned(),
        detail: serde_json::json!({}),
        task_id: None,
    };
    rig.store.event_append(parked).await.unwrap();
}

async fn first_rowid(rig: &Rig, sql_text: &'static str, param: String) -> Option<i64> {
    rig.nudges.idle().await;
    rig.store
        .call(move |conn| {
            let found = conn.query_row(sql_text, [param], |r| r.get::<_, Option<i64>>(0))?;
            Ok(found)
        })
        .await
        .unwrap()
}

async fn recovered_rowid(rig: &Rig, old: &str) -> Option<i64> {
    first_rowid(
        rig,
        "SELECT min(rowid) FROM orchestration_events WHERE kind = 'recycle_fleet_recovered' AND manager_session_id = ?1",
        old.to_owned(),
    )
    .await
}

async fn died_nudge_rowid(rig: &Rig, old: &str) -> Option<i64> {
    first_rowid(
        rig,
        "SELECT min(rowid) FROM orchestration_events WHERE kind = 'session_message_queued' AND worker_session_id = ?1 AND detail_json LIKE '%died before becoming ready%'",
        old.to_owned(),
    )
    .await
}

/// A halted lineage whose successor died and was reclaimed by a claim that committed the retirement, then failed: the question stays on the retired
/// successor. Nothing is running; the fault is still planted.
pub(super) async fn claimed_but_unfinished(rig: &Rig) -> (Session, String) {
    let halting = recycler(rig);
    let (old, fresh) = halted(rig, &halting).await;
    halting.stop().await;
    plant_question(rig, "qf", &fresh, "2999-01-01T00:00:00.000Z").await;
    sql(rig, PLANT_QUESTIONS).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(rig, &fresh) }).await;
    let (queue, timings) = settler_parts(rig);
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
    assert!(get(rig, &fresh).await.archived_at.is_some(), "the claim committed the retirement before the fleet moved");
    assert_eq!(question_owner(rig, "qf").await, fresh);
    assert!(events_of(rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    (old, fresh)
}

async fn assert_finished_once(rig: &Rig, old: &str) {
    assert_eq!(question_owner(rig, "qf").await, old, "the step that failed is done");
    assert_eq!(events_of(rig, "recycle_fleet_recovered", old).await.len(), 1, "one recovery event");
    assert_eq!(died_nudges(rig, old).await, 1, "one died nudge");
    assert!(
        recovered_rowid(rig, old).await < died_nudge_rowid(rig, old).await,
        "the completion marker is filed before the died nudge, as the hand-back does"
    );
}

#[tokio::test]
async fn a_claim_that_stopped_before_its_recovery_is_finished_at_the_next_boot_exactly_once() {
    let rig = rig_in("finish-boot", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let boot = recycler(&rig);
    boot.spawn_boot_finish(None);
    boot.spawn_boot_finish(None);
    until("the finishers to end", || async { boot.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
    assert!(alive(&rig, &old.id), "the predecessor was never stopped");
}

/// S8: the boot's finish waits for the recovery pass, with no clock: one poll of the wait is pending while the pass runs, ready once it ended, and ready with
/// "stop" when the daemon stops first. A finisher started before the pass has resumed the predecessor would read it as dead and file a false alert.
#[tokio::test]
async fn the_boot_finish_waits_for_the_recovery_pass_to_end() {
    let rig = rig_in("finish-boot-wait", &FAST, false).await;
    let waiting = recycler(&rig);
    let pass = CancellationToken::new();
    let pending = tokio::time::timeout(std::time::Duration::ZERO, waiting.recovery_ended(Some(pass.clone()))).await;
    assert!(pending.is_err(), "a pass that has not ended is waited for: {pending:?}");
    pass.cancel();
    assert!(waiting.recovery_ended(Some(pass)).await, "the ended pass lets the finish run");
    assert!(waiting.recovery_ended(None).await, "no pass, nothing to wait for");
    waiting.stop().await;
    assert!(!waiting.recovery_ended(Some(CancellationToken::new())).await, "a stopped daemon runs no finish");
}

/// T1: the boot finish's body is polled once under a pass that has not ended and touches nothing (the list of owed pairs is never polled), and once the pass
/// ended it lists and starts a finisher. No clock and no race: a call site that drops the wait fails the first assertion deterministically.
#[tokio::test]
async fn the_boot_finish_lists_nothing_until_the_recovery_pass_ended() {
    let rig = rig_in("finish-boot-lists", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let boot = recycler(&rig);
    let pass = CancellationToken::new();
    let listed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let list = |flag: std::sync::Arc<std::sync::atomic::AtomicBool>, store: loom_store::Store| async move {
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
        store.recycle_list_unfinished().await
    };
    let body = boot.boot_finish(Some(pass.clone()), list(listed.clone(), rig.store.clone()));
    let polled = tokio::time::timeout(std::time::Duration::ZERO, body).await;
    assert!(polled.is_err(), "a pass that has not ended is waited for: {polled:?}");
    assert!(!listed.load(std::sync::atomic::Ordering::SeqCst), "nothing is listed before the pass ended");
    pass.cancel();
    boot.boot_finish(Some(pass), list(listed.clone(), rig.store.clone())).await;
    assert!(listed.load(std::sync::atomic::Ordering::SeqCst), "the ended pass lets the finish list its pairs");
    until("the finishers to end", || async { boot.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
}

/// S8 end to end: the predecessor is dead until the recovery pass resumes it, and the boot's finish started with the pass's token files no alert and finishes
/// the pair once, in this process. (A finish started at once would read the dead predecessor and file `successor-died`; `the_boot_finish_waits_...` is the
/// deterministic kill of that, this one is the observable consequence.)
#[tokio::test]
async fn a_boot_finish_started_before_the_recovery_pass_resumed_the_predecessor_files_no_died_alert() {
    let rig = rig_in("finish-boot-pass", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    sql(&rig, &format!("UPDATE sessions SET engine_session_id = 'engine-p' WHERE id = '{}'", old.id)).await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let boot = recycler(&rig);
    let pass = CancellationToken::new();
    boot.spawn_boot_finish(Some(pass.clone()));
    rig.svc.resume(&old.id, auto()).await.unwrap();
    pass.cancel();
    until("the finishers to end", || async { boot.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
    assert!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty(), "the predecessor was live when the finish first looked");
    assert_eq!(boot.finisher_waits(), 0);
}

#[tokio::test]
async fn a_lineage_already_recovered_is_untouched_by_every_trigger() {
    let rig = rig_in("finish-recovered", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let first = recycler(&rig);
    assert_eq!(first.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::Done);
    assert_finished_once(&rig, &old.id).await;
    let (events, rows) = (events_of(&rig, "recycle_fleet_recovered", &old.id).await, died_nudges(&rig, &old.id).await);
    let again = recycler(&rig);
    assert_eq!(again.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::Settled);
    again.spawn_boot_finish(None);
    let refusal = again.reattempt(&old.id, "note").await.expect_err("nothing is owed and nothing is halted");
    assert!(refusal.message.contains("not a halted recycle predecessor"), "{}", refusal.message);
    until("the finishers to end", || async { again.settles_running() == 0 }).await;
    assert_eq!((events_of(&rig, "recycle_fleet_recovered", &old.id).await, died_nudges(&rig, &old.id).await), (events, rows));
}

#[tokio::test]
async fn a_live_successor_is_never_retired_by_a_finish() {
    let rig = rig_in("finish-live-successor", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    let marker = loom_store::EventInput {
        manager_session_id: old.id.clone(),
        worker_session_id: Some(fresh.clone()),
        kind: "recycle_successor_retired".to_owned(),
        detail: serde_json::json!({ "predecessorId": old.id }),
        task_id: None,
    };
    rig.store.event_append(marker).await.unwrap();
    assert!(alive(&rig, &fresh), "a retirement marker names a successor that is alive");
    let finishing = recycler(&rig);
    assert_eq!(finishing.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::SuccessorLive);
    finishing.spawn_boot_finish(None);
    until("the finishers to end", || async { finishing.settles_running() == 0 }).await;
    let row = get(&rig, &fresh).await;
    assert_eq!(
        (row.archived_at.is_none(), row.resumability.as_str() != "dead", row.recycled_from.as_deref()),
        (true, true, Some(old.id.as_str()))
    );
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    assert_eq!(get(&rig, "w1").await.parent_session_id.as_deref(), Some(old.id.as_str()), "no fleet moved");
}

#[tokio::test]
async fn a_dead_predecessor_is_never_resurrected_and_the_pair_is_alerted_once_across_triggers() {
    let rig = rig_in("finish-dead-predecessor", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let finishing = recycler(&rig);
    assert_eq!(finishing.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::PredecessorGone);
    assert_eq!(finishing.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::PredecessorGone);
    finishing.spawn_boot_finish(None);
    until("the boot's finisher", || async { finishing.finishers_running() == 1 }).await;
    until("the finisher's attempts to find the predecessor gone", || async { finishing.finisher_waits() >= 3 }).await;
    assert_eq!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await,
        [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": false, "reason": "successor-died" })],
        "one alert, however many triggers found the pair"
    );
    assert_eq!(question_owner(&rig, "qf").await, fresh, "the fleet is not moved onto a dead predecessor");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    finishing.stop().await;
}

/// A finisher whose predecessor is dead does not end: it waits at the slow poll, and once the predecessor is live again it finishes the hand-back in this
/// process, with the one alert it had filed still the only one.
#[tokio::test]
async fn a_finisher_waits_for_a_dead_predecessor_and_finishes_once_it_is_live_again() {
    let rig = rig_in("finish-waits", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    sql(&rig, &format!("UPDATE sessions SET engine_session_id = 'engine-p' WHERE id = '{}'", old.id)).await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let finishing = recycler(&rig);
    finishing.spawn_boot_finish(None);
    until("the one alert", || async { events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len() == 1 }).await;
    assert_eq!(finishing.finishers_running(), 1, "the finisher outlives the alert and keeps waiting");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    rig.svc.resume(&old.id, auto()).await.unwrap();
    until("the finisher's end", || async { finishing.finishers_running() == 0 && finishing.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
    assert_eq!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(), 1, "one alert in total");
}

/// An alert of another reason for the same successor never stands in for the successor-died alert, and two paths that find the predecessor gone at the
/// same time file one.
#[tokio::test]
async fn the_died_alert_is_deduped_by_its_own_reason_and_filed_once_by_concurrent_paths() {
    let rig = rig_in("finish-alert-reason", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    file_halted_alert(&rig, &old.id, &fresh).await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let (queue, timings) = settler_parts(&rig);
    let lineages = Default::default();
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &lineages,
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    tokio::join!(settler.file_successor_died(&old.id, &fresh), settler.file_successor_died(&old.id, &fresh));
    let reasons: Vec<_> =
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await.iter().map(|d| d["reason"].as_str().unwrap().to_owned()).collect();
    assert_eq!(reasons, ["timeout", "successor-died"], "the timeout alert did not count, and the two concurrent paths filed one");
}

/// The boot's finish moves every child of the dead successor, the exited ones the crash pass counted as failed included, and says so honestly. The
/// workers step is faulted first: nothing moves, the finisher retries, and the fleet comes back whole once the fault lifts.
#[tokio::test]
async fn a_boot_finish_moves_the_exited_workers_too_and_its_nudge_says_how_many_came_back_live_and_exited() {
    let rig = rig_in("finish-boot-workers", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    for (id, state) in [("w2", "exited"), ("w3", "live"), ("w4", "exited")] {
        let row = format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, parent_session_id)
             VALUES ('{id}', 'p', 'a', '/w', '{state}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{fresh}')"
        );
        sql(&rig, &row).await;
    }
    park(&rig, "w4").await;
    sql(&rig, "CREATE TRIGGER judge_w2 BEFORE UPDATE OF parent_session_id ON sessions WHEN OLD.id = 'w2' BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    rig.store.recycle_claim_reclaim(old.id.clone(), fresh.clone(), "retired".to_owned()).await.unwrap();
    let boot = recycler_booted_after_the_test_began(&rig).await;
    boot.spawn_boot_finish(None);
    // Ends on the fault OR on the finisher's own end, so a finish that never meets the fault is decided by the asserts below, not by this wait.
    until("a failed attempt at the workers step", || async { boot.finisher_failures() >= 1 || boot.settles_running() == 0 }).await;
    for id in ["w2", "w3", "w4"] {
        assert_eq!(get(&rig, id).await.parent_session_id.as_deref(), Some(fresh.as_str()), "{id}: the faulted step moved nothing");
    }
    sql(&rig, "DROP TRIGGER judge_w2").await;
    until("the end", || async { boot.settles_running() == 0 }).await;
    for id in ["w2", "w3", "w4"] {
        assert_eq!(get(&rig, id).await.parent_session_id.as_deref(), Some(old.id.as_str()), "{id} is back on the predecessor");
    }
    assert_eq!(
        events_of(&rig, "recycle_fleet_recovered", &old.id).await,
        [
            serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reparentedWorkers": 3, "predecessorStopping": false, "exitedWorkers": 1, "parkedWorkers": 1 })
        ]
    );
    let nudge = format!(
        "[loom:recycle-failed] your successor {} died before becoming ready — your recycle did not take effect; workers moved back to you: 1 live, 1 parked, 1 exited (the exited ones need re-dispatch); your wakes/questions/cap-queue/pending are back on you — re-read worker_list to continue.",
        short(&fresh)
    );
    assert_eq!(queued_for(&rig, &old.id).await.last(), Some(&(nudge, "system".to_owned(), "warning".to_owned())));
}

/// The live paths keep the reference's live-only workers step: an exited worker stays where it was.
#[tokio::test]
async fn a_live_finish_leaves_an_exited_worker_on_the_retired_successor() {
    let rig = rig_in("finish-live-workers", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, parent_session_id)
         VALUES ('w2', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{fresh}')"
    );
    sql(&rig, &row).await;
    assert_eq!(recycler(&rig).finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::Done);
    assert_eq!(get(&rig, "w2").await.parent_session_id.as_deref(), Some(fresh.as_str()));
}

/// Every owed pair of the predecessor is finished by one reattempt, not only the first.
#[tokio::test]
async fn a_reattempt_finishes_every_owed_pair_of_its_predecessor() {
    let rig = rig_in("finish-reattempt-several", &FAST, false).await;
    let (old, first) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, recycled_from)
         VALUES ('second', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager', '{}')",
        old.id
    );
    sql(&rig, &row).await;
    plant_question(&rig, "qg", "second", "2999-01-01T00:00:00.000Z").await;
    // PLANTED: two owed pairs on one predecessor, which a single reclaim path never leaves behind.
    rig.store.recycle_claim_reclaim(old.id.clone(), "second".to_owned(), "retired".to_owned()).await.unwrap();
    assert_eq!(rig.store.recycle_unfinished_for(old.id.clone()).await.unwrap().len(), 2, "two retired pairs are owed");
    let answered = recycler(&rig).reattempt(&old.id, "note").await.expect("owed pairs are finished, not refused");
    assert_eq!(answered, Reattempted::Reclaimed { successor_id: first }, "the first owed pair answers");
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 2, "both pairs were finished");
    assert_eq!((question_owner(&rig, "qf").await, question_owner(&rig, "qg").await), (old.id.clone(), old.id.clone()));
}

/// S3: one pair finishes and another faults in the same reattempt: the answer names the finished pair as reclaimed and the faulting one, never a bare store
/// fault as if nothing had happened.
#[tokio::test]
async fn a_reattempt_that_finishes_one_pair_and_faults_on_another_names_both() {
    let rig = rig_in("finish-reattempt-partial", &FAST, false).await;
    let (old, faulting) = claimed_but_unfinished(&rig).await;
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, recycled_from)
         VALUES ('finishing', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager', '{}')",
        old.id
    );
    sql(&rig, &row).await;
    // PLANTED: two owed pairs on one predecessor, which a single reclaim path never leaves behind; the second has nothing to fault on.
    rig.store.recycle_claim_reclaim(old.id.clone(), "finishing".to_owned(), "retired".to_owned()).await.unwrap();
    let reattempting = recycler(&rig);
    let refusal = reattempting.reattempt(&old.id, "note").await.expect_err("one pair still faults");
    assert_ne!(refusal.message, STORE_FAULT, "the finished pair is reported, not hidden behind a bare fault");
    assert!(
        refusal.message.contains(&format!("the hand-back of your successor {} was finished", short("finishing"))),
        "{}",
        refusal.message
    );
    assert!(refusal.message.contains(&format!("the hand-back of {}", short(&faulting))), "{}", refusal.message);
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1, "only the finishing pair completed");
    reattempting.stop().await;
}

/// A recycle never starts over an owed hand-back: it finishes what it can first, refuses while a step still fails, and queues behind the lineage's actor.
#[tokio::test]
async fn a_recycle_finishes_what_is_owed_first_and_refuses_while_a_step_still_fails() {
    let rig = rig_in("finish-recycle-refuses", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    let refused = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(matches!(&refused, Err(crate::recycle::RecycleError::Refused(_))), "a faulted step still owes the hand-back: {refused:?}");
    let Err(crate::recycle::RecycleError::Refused(message)) = refused else { unreachable!("asserted above") };
    assert!(message.contains(&format!("the hand-back of your dead successor {} is not finished", short(&fresh))), "{message}");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    // The refusal left a finisher retrying: it ends here, so the only second actor the lock sees below is the second recycle.
    recycling.stop().await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let recycling = recycler(&rig);
    let held = recycling.hold_lineage(&old.id).await;
    let second = tokio::spawn({
        let (recycling, old) = (recycling.clone(), old.id.clone());
        async move { recycling.recycle_manager(&old, "the handoff").await }
    });
    queued_behind(&recycling, &old.id, || async { second.is_finished() }).await;
    assert!(!second.is_finished(), "the recycle waits for the actor inside its move");
    drop(held);
    let recycled = second.await.unwrap().expect("the owed hand-back was finished first, then the recycle went on");
    assert_eq!(
        events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(),
        1,
        "the owed hand-back was finished once, before the new recycle"
    );
    assert_eq!(
        question_owner(&rig, "qf").await,
        recycled.new_manager_session_id,
        "the request went back to the predecessor and on to the new successor"
    );
    recycling.stop().await;
}

/// PLANTED old pair (a retirement with no completion, as an upgraded database can hold) whose predecessor a later recycle superseded: nothing can finish it,
/// so the state closes it, with no event, no nudge and no alert.
#[tokio::test]
async fn a_planted_pair_whose_predecessor_was_superseded_is_closed_by_the_state_alone() {
    let rig = rig_in("finish-obsolete", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    assert_eq!(rig.store.recycle_list_unfinished().await.unwrap().len(), 1, "the pair is owed until it is superseded");
    let later = "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, recycled_from) VALUES ('later', 'p', 'a', '/w', 'live', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'manager', 'OLD')";
    sql(&rig, &later.replace("OLD", &old.id)).await;
    assert!(rig.store.recycle_list_unfinished().await.unwrap().is_empty(), "the store no longer lists a superseded pair");
    let boot = recycler(&rig);
    assert_eq!(boot.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::Obsolete);
    boot.spawn_boot_finish(None);
    until("the boot's end", || async { boot.settles_running() == 0 }).await;
    assert_eq!(died_nudges(&rig, &old.id).await, 0, "no nudge");
    assert!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty(), "no alert");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "nothing was handed back");
    assert_eq!(question_owner(&rig, "qf").await, fresh, "nothing moved");
}

/// An ARCHIVED predecessor is never obsolete: the boot's crash pass archives every manager it recovers, and a resume clears it. The pair is alerted once, the
/// finisher keeps polling, and once the predecessor is resumed it finishes the hand-back in this process.
#[tokio::test]
async fn an_archived_predecessor_is_waited_for_and_finished_once_it_is_resumed() {
    let rig = rig_in("finish-archived", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    // PLANTED: the state the crash pass leaves a recovered manager in, written directly (the pass and a failed resume are not run here).
    sql(
        &rig,
        &format!("UPDATE sessions SET engine_session_id = 'engine-p', archived_at = '2026-01-01T00:00:00.000Z' WHERE id = '{}'", old.id),
    )
    .await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let boot = recycler(&rig);
    boot.spawn_boot_finish(None);
    // Ends on the alert OR on the finisher's own end, so a finisher that closes the pair is decided by the asserts below, not by this wait.
    until("the one alert", || async {
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len() == 1 || boot.settles_running() == 0
    })
    .await;
    assert_eq!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(), 1, "the archived predecessor's pair is alerted once");
    until("two waits of the finisher", || async { boot.finisher_waits() >= 2 }).await;
    assert_eq!(boot.finishers_running(), 1, "the finisher outlives the alert and keeps waiting for the predecessor");
    assert_eq!(rig.store.recycle_list_unfinished().await.unwrap().len(), 1, "the archived predecessor's pair is still owed");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    rig.svc.resume(&old.id, auto()).await.unwrap();
    until("the finisher's end", || async { boot.finishers_running() == 0 && boot.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
    assert_eq!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(), 1, "one alert in total");
}

/// The worker scope belongs to the PAIR: a pair retired before this process booted moves every child whichever path finishes it, here the first thing that
/// touches it is a recycle's own check over what is owed.
#[tokio::test]
async fn a_pair_retired_before_the_boot_is_finished_with_the_boot_scope_by_a_recycle_too() {
    let rig = rig_in("finish-pair-scope", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, parent_session_id)
         VALUES ('w2', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', '{fresh}')"
    );
    sql(&rig, &row).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    rig.store.recycle_claim_reclaim(old.id.clone(), fresh.clone(), "retired".to_owned()).await.unwrap();
    let recycling = recycler_booted_after_the_test_began(&rig).await;
    recycling.recycle_manager(&old.id, "the handoff").await.expect("the owed hand-back was finished first, then the recycle went on");
    let recovered = events_of(&rig, "recycle_fleet_recovered", &old.id).await;
    assert_eq!(recovered.len(), 1);
    assert_eq!(
        (recovered[0]["exitedWorkers"].as_u64(), recovered[0]["reparentedWorkers"].as_u64()),
        (Some(1), Some(1)),
        "the exited worker was moved"
    );
    let nudges = queued_for(&rig, &old.id).await;
    let nudge = nudges.iter().find(|(text, ..)| text.contains("died before becoming ready")).expect("the died nudge");
    assert!(nudge.0.contains("workers moved back to you: 0 live, 1 exited (the exited ones need re-dispatch)"), "{}", nudge.0);
    assert!(!nudge.0.contains("your workers/"), "no claim that live workers are back on the predecessor: {}", nudge.0);
    recycling.stop().await;
}

/// A pair whose successor is alive owes nothing a recycle must wait for: it is neither finished, nor logged as finished, nor does it block.
#[tokio::test]
async fn a_live_successor_owed_pair_never_blocks_a_recycle() {
    let rig = rig_in("finish-live-owed", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    let marker = loom_store::EventInput {
        manager_session_id: old.id.clone(),
        worker_session_id: Some(fresh.clone()),
        kind: "recycle_successor_retired".to_owned(),
        detail: serde_json::json!({ "predecessorId": old.id }),
        task_id: None,
    };
    rig.store.event_append(marker).await.unwrap();
    assert!(alive(&rig, &fresh));
    let recycling = recycler(&rig);
    let recycled = recycling.recycle_manager(&old.id, "the handoff").await;
    // The recycle is refused by the start itself (the halted predecessor already has a successor), never by the owed check.
    assert!(
        matches!(recycled, Err(crate::recycle::RecycleError::AlreadyRecycled)),
        "an owed pair with a live successor does not block the recycle: {recycled:?}"
    );
    assert_eq!(recycling.finishers_running(), 0, "no finisher was started for a live successor");
    assert!(events_of(&rig, "recycle_self_recycle_blocked", &old.id).await.is_empty(), "nothing was refused over an owed pair");
}

/// A pair whose finish keeps faulting refuses at most three recycles, each recorded; the fourth proceeds and files one alert naming the stranded pair.
#[tokio::test]
async fn a_faulting_owed_pair_refuses_three_recycles_and_the_fourth_proceeds_with_an_alert() {
    let rig = rig_in("finish-refusal-bound", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for refusal in 1..=3 {
        let refused = recycling.recycle_manager(&old.id, "the handoff").await.expect_err("the hand-back still faults");
        let crate::recycle::RecycleError::Refused(message) = refused else { panic!("a refusal, got {refused:?}") };
        assert!(message.contains(&format!("(refusal {refusal} of 3)")), "{message}");
    }
    assert!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty(), "no alert while the refusals last");
    let fourth = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(fourth.is_ok(), "the fourth recycle proceeds: {fourth:?}");
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts.len(), 1, "one alert");
    assert_eq!((alerts[0]["deadSuccessorId"].as_str(), alerts[0]["reason"].as_str()), (Some(fresh.as_str()), Some("hand-back-stranded")));
    let blocked = events_of(&rig, "recycle_self_recycle_blocked", &old.id).await;
    assert_eq!(blocked.iter().filter(|d| d["proceeded"] != true).count(), 3, "each refusal is a durable event");
    assert_eq!(blocked.iter().filter(|d| d["proceeded"] == true).count(), 1, "the proceed past the bound is the marker of the episode");
    recycling.stop().await;
}

/// Two owed pairs of one dead predecessor are alerted once each, however many times the finishers poll: the dedupe is per pair, never the latest fleet event.
#[tokio::test]
async fn two_owed_pairs_of_a_dead_predecessor_are_alerted_once_each_across_many_polls() {
    let rig = rig_in("finish-two-alerts", &FAST, false).await;
    let (old, _first) = claimed_but_unfinished(&rig).await;
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, recycled_from)
         VALUES ('second', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager', '{}')",
        old.id
    );
    sql(&rig, &row).await;
    // PLANTED: two owed pairs on one dead predecessor.
    rig.store.recycle_claim_reclaim(old.id.clone(), "second".to_owned(), "retired".to_owned()).await.unwrap();
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let finishing = recycler(&rig);
    finishing.spawn_boot_finish(None);
    let pairs = 2;
    until("five polls of each pair", || async { finishing.finisher_waits() >= 5 * pairs }).await;
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts.len(), 2, "one alert per pair: {alerts:?}");
    assert_ne!(alerts[0]["deadSuccessorId"], alerts[1]["deadSuccessorId"]);
    finishing.stop().await;
}

#[tokio::test]
async fn a_reattempt_finishes_its_own_retired_but_unrecovered_successor_and_answers_a_reclaim() {
    let rig = rig_in("finish-reattempt", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let reattempting = recycler(&rig);
    let outcome = reattempting.reattempt(&old.id, "note").await;
    assert!(outcome.is_ok(), "an owed hand-back is finished, not refused: {outcome:?}");
    assert_eq!(outcome.unwrap_or_else(|refusal| unreachable!("{refusal:?}")), Reattempted::Reclaimed { successor_id: fresh.clone() });
    assert_finished_once(&rig, &old.id).await;
    let second = reattempting.reattempt(&old.id, "note").await.expect_err("nothing is owed any more");
    assert!(second.message.contains("not a halted recycle predecessor"), "{}", second.message);
    assert_finished_once(&rig, &old.id).await;
}

/// The live path of the card: the claim committed, a store fault stopped the hand-back, the retry finds no halted successor (the link is cut). The finisher the
/// failed reattempt started completes it once the fault lifts, with one recovery and one nudge, after at least two failed attempts.
#[tokio::test]
async fn a_reattempt_that_faults_after_its_claim_is_finished_by_the_background_finisher_once_the_fault_lifts() {
    let rig = rig_in("finish-background", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    plant_question(&rig, "qf", &fresh, "2999-01-01T00:00:00.000Z").await;
    sql(&rig, PLANT_QUESTIONS).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let reattempting = recycler(&rig);
    let refusal = reattempting.reattempt(&old.id, "note").await.expect_err("the fault is the answer");
    assert_eq!(refusal.message, STORE_FAULT);
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the claim committed before the fault");
    assert_eq!(reattempting.finishers_running(), 1, "the failed claimer left a finisher behind");
    until("two failed attempts of the finisher", || async { reattempting.finisher_failures() >= 2 }).await;
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "nothing is filed while the fault stands");
    sql(&rig, UNPLANT_QUESTIONS).await;
    until("the finisher's end", || async { reattempting.finishers_running() == 0 && reattempting.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
}

#[tokio::test]
async fn a_second_trigger_for_the_same_pair_starts_no_second_finisher() {
    let rig = rig_in("finish-dedupe", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    let finishing = recycler(&rig);
    finishing.spawn_finisher(old.id.clone(), fresh.clone());
    finishing.spawn_finisher(old.id.clone(), fresh.clone());
    assert_eq!(finishing.finishers_running(), 1, "one finisher per pair");
    assert_eq!(finishing.settles_running(), 1, "and one tracked task");
    until("a failed attempt", || async { finishing.finisher_failures() >= 1 }).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    until("the end", || async { finishing.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
}

#[tokio::test]
async fn a_stop_ends_the_background_finisher_and_leaves_the_hand_back_for_the_next_boot() {
    // A slow poll of ten minutes: only the stop's cancel can end the finisher's wait in time.
    let slow = [FAST[0], FAST[1], ("LOOM_RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS", "600000")];
    let rig = rig_in("finish-stop", &slow, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    let finishing = recycler(&rig);
    finishing.spawn_finisher(old.id.clone(), fresh.clone());
    until("a failed attempt", || async { finishing.finisher_failures() >= 1 }).await;
    let stopped = tokio::time::timeout(Duration::from_secs(10), finishing.stop()).await;
    assert!(stopped.is_ok(), "a stop ends the finisher's wait instead of sitting out its slow poll");
    assert_eq!((finishing.finishers_running(), finishing.settles_running()), (0, 0), "the stop waited for the finisher to end");
    sql(&rig, UNPLANT_QUESTIONS).await;
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "an ended finisher files nothing once the fault lifts");
    let next_boot = recycler(&rig);
    next_boot.spawn_boot_finish(None);
    until("the next boot's finish", || async { next_boot.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
}

/// The live settle's hand-back fails after its claim committed: the marker left in the claim's transaction, the loop reports the failure and a finisher
/// completes the lineage.
#[tokio::test]
async fn a_live_settle_whose_hand_back_fails_after_the_claim_is_finished_by_a_finisher() {
    let rig = rig_in("finish-live-settle", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let live = recycler(&rig);
    let fresh = live.recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    plant_question(&rig, "qf", &fresh, "2999-01-01T00:00:00.000Z").await;
    sql(&rig, PLANT_QUESTIONS).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    // A finisher keeps the settle's task count above zero while the fault stands; without one the settle's own task has ended.
    until("the finisher's failed attempt or the settle's end", || async { live.finisher_failures() >= 1 || live.settles_running() == 0 })
        .await;
    assert_eq!(live.finishers_running(), 1, "the failed hand-back left a finisher");
    assert!(marker_cleared(&rig).await, "the claim cleared the marker in the transaction that retired the successor");
    assert_eq!(events_of(&rig, "recycle_successor_retired", &old.id).await.len(), 1);
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    sql(&rig, UNPLANT_QUESTIONS).await;
    until("the end", || async { live.settles_running() == 0 }).await;
    assert_finished_once(&rig, &old.id).await;
}

/// The crash window: a retirement that cannot commit leaves the marker (the boot's settle reconcile owns the lineage) and no retired key; once it commits the
/// marker is gone with it.
#[tokio::test]
async fn the_settle_marker_and_the_retired_key_are_never_apart_across_a_failed_retirement() {
    let rig = rig_in("finish-marker-window", &FAST, false).await;
    let old = manager_with_worker(&rig).await;
    let live = recycler(&rig);
    let fresh = live.recycle_manager(&old.id, "the handoff").await.unwrap().new_manager_session_id;
    sql(&rig, PLANT_RETIREMENT).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the finisher's failed attempt", || async { live.finisher_failures() >= 1 }).await;
    assert!(!marker_cleared(&rig).await, "the retirement did not commit, so the marker still stands");
    assert!(events_of(&rig, "recycle_successor_retired", &old.id).await.is_empty(), "and there is no retired key");
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "nothing moved");
    assert_eq!(live.finishers_running(), 1, "the failed hand-back left a finisher");
    sql(&rig, "DROP TRIGGER judge_retired").await;
    until("the end", || async { live.settles_running() == 0 }).await;
    assert!(marker_cleared(&rig).await);
    assert_eq!(events_of(&rig, "recycle_successor_retired", &old.id).await.len(), 1);
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1, "the finisher completed the lineage once");
}

/// A finisher queues behind an actor that is inside its move on the lineage, and finds the lineage settled once the actor lets go.
#[tokio::test]
async fn a_finish_queues_behind_an_actor_that_is_inside_its_move() {
    let rig = rig_in("finish-lineage-lock", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let finishing = recycler(&rig);
    let first = finishing.hold_lineage(&old.id).await;
    let second = tokio::spawn({
        let (finishing, old, fresh) = (finishing.clone(), old.id.clone(), fresh.clone());
        async move { finishing.finish_hand_back(&old, &fresh).await }
    });
    queued_behind(&finishing, &old.id, || async { second.is_finished() }).await;
    assert!(!second.is_finished(), "the finish waits while the first actor holds the lineage");
    assert_eq!(question_owner(&rig, "qf").await, fresh, "nothing moved while the first actor holds it");
    drop(first);
    assert_eq!(second.await.unwrap().unwrap(), crate::recycle::Finish::Done);
    assert_finished_once(&rig, &old.id).await;
}
