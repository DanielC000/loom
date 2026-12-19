//! A recycle over an owed hand-back whose finish keeps faulting: never silent, never stuck (card b9cb561b, rulings Q1, Q2, Q4, Q11, Q12). The fault is the
//! planted questions trigger of `finish.rs`; a second trigger makes the log refuse the refusal event or the alert, and a malformed row makes it unreadable.

use super::finish::{claimed_but_unfinished, UNPLANT_QUESTIONS};
use super::*;
use crate::recycle::RecycleError;

const REFUSE_ALERT: &str = "CREATE TRIGGER judge_alert BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_fleet_unresolved' BEGIN SELECT RAISE(ABORT, 'planted'); END";
const UNPLANT_ALERT: &str = "DROP TRIGGER judge_alert";
const REFUSE_COUNT: &str = "CREATE TRIGGER judge_count BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_self_recycle_blocked' BEGIN SELECT RAISE(ABORT, 'planted'); END";

async fn refused(recycling: &Recycler, old: &str) -> String {
    let answer = recycling.recycle_manager(old, "the handoff").await;
    assert!(matches!(&answer, Err(RecycleError::Refused(_))), "a refusal, got {answer:?}");
    answer.err().map(|error| error.to_string()).unwrap_or_default()
}

/// PLANTED: a second owed pair on one predecessor, which a single reclaim path never leaves behind; its question makes its finish fault like the first's.
async fn second_owed_pair(rig: &Rig, old: &str) {
    successor_row(rig, "second", old).await;
    plant_question(rig, "q2", "second", "2999-01-01T00:00:00.000Z").await;
    rig.store.recycle_claim_reclaim(old.to_owned(), "second".to_owned(), "retired".to_owned()).await.unwrap();
}

#[tokio::test]
async fn a_refusal_is_worded_as_a_count_only_once_it_is_durable() {
    let rig = rig_in("owed-count-unwritable", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, REFUSE_COUNT).await;
    let recycling = recycler(&rig);
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("could not be counted"), "{message}");
    assert!(!message.contains("refusal 1 of 3"), "an uncounted refusal is never worded as a count: {message}");
    assert!(events_of(&rig, "recycle_self_recycle_blocked", &old.id).await.is_empty());
    recycling.stop().await;
}

#[tokio::test]
async fn the_fourth_recycle_proceeds_only_once_its_alert_is_durable() {
    let rig = rig_in("owed-alert-unwritable", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    sql(&rig, REFUSE_ALERT).await;
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("alert") && message.contains("could not be filed"), "{message}");
    assert!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty(), "no alert is durable");
    sql(&rig, UNPLANT_ALERT).await;
    let proceeded = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(proceeded.is_ok(), "the alert is durable now: {proceeded:?}");
    assert_eq!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(), 1);
    recycling.stop().await;
}

/// S1: the recycle after the bound proceeds only once the marker that ends the episode is durable; until then it refuses and says why, and the alert (filed
/// once) is not filed again.
#[tokio::test]
async fn the_recycle_after_the_bound_proceeds_only_once_its_episode_boundary_is_durable() {
    let rig = rig_in("owed-marker-unwritable", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    sql(&rig, "CREATE TRIGGER judge_marker BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_self_recycle_blocked' AND json_extract(NEW.detail_json, '$.proceeded') = 1 BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("could not be written"), "{message}");
    assert_eq!(markers_of(&rig, &old.id).await, 0);
    sql(&rig, "DROP TRIGGER judge_marker").await;
    let proceeded = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(proceeded.is_ok(), "the boundary is durable now: {proceeded:?}");
    assert_eq!((markers_of(&rig, &old.id).await, events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len()), (1, 1));
    recycling.stop().await;
}

/// Each faulting pair is counted on its own: the second is not hidden behind the first.
#[tokio::test]
async fn two_faulting_owed_pairs_are_each_refused_and_counted_on_their_own() {
    let rig = rig_in("owed-two-pairs", &FAST, false).await;
    let (old, first) = claimed_but_unfinished(&rig).await;
    second_owed_pair(&rig, &old.id).await;
    let recycling = recycler(&rig);
    refused(&recycling, &old.id).await;
    let blocked = events_of(&rig, "recycle_self_recycle_blocked", &old.id).await;
    let mut named: Vec<&str> = blocked.iter().filter_map(|d| d["owedSuccessorId"].as_str()).collect();
    named.sort_unstable();
    let mut expected = vec![first.as_str(), "second"];
    expected.sort_unstable();
    assert_eq!(named, expected, "one counted refusal per pair: {blocked:?}");
    assert!(blocked.iter().all(|d| d["refusal"] == 1));
    let rows = rig.store.events_for_session(old.id.clone()).await.unwrap();
    let refusals: Vec<_> = rows.iter().filter(|e| e.kind == "recycle_self_recycle_blocked").collect();
    assert_eq!(refusals.len(), 2);
    assert!(
        refusals.iter().all(|e| e.worker_session_id.is_none()),
        "the worker field is the session that was refused, and no session was: {refusals:?}"
    );
    recycling.stop().await;
}

/// A state that cannot be read is no reason to refuse for ever: the alert is filed and the recycle goes on.
#[tokio::test]
async fn an_unreadable_log_files_the_alert_and_the_recycle_proceeds() {
    let rig = rig_in("owed-unreadable", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    let row = format!(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json) VALUES ('malformed', '2026-01-01T00:00:00.000Z', '{}', 'note', 'not json')",
        old.id
    );
    sql(&rig, &row).await;
    let recycling = recycler(&rig);
    let proceeded = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(proceeded.is_ok(), "the unreadable log did not stick the manager: {proceeded:?}");
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert_eq!((alerts[0]["reason"].as_str(), alerts[0]["stateReadable"].as_bool()), (Some("hand-back-stranded"), Some(false)));
    assert_eq!(alerts[0]["deadSuccessorId"], fresh.as_str(), "the pair is known, so it is named");
    recycling.stop().await;
}

/// S4: when not even the owed list can be read no pair is known, and the alert names none: the field is absent, never `null` (a consumer that checks for a
/// string, as attention-push and the lineage reads do, would take a null for a successor's id that does not exist).
#[tokio::test]
async fn an_alert_for_an_unreadable_owed_list_names_no_pair() {
    let rig = rig_in("owed-unlistable", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let row = format!(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json) VALUES ('malformed', '2026-01-01T00:00:00.000Z', '{}', 'recycle_fleet_recovered', 'not json')",
        old.id
    );
    sql(&rig, &row).await;
    let recycling = recycler(&rig);
    let proceeded = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(proceeded.is_ok(), "an unlistable state did not stick the manager: {proceeded:?}");
    let alerts = events_of(&rig, "recycle_fleet_unresolved", &old.id).await;
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert_eq!(alerts[0].get("deadSuccessorId"), None, "no pair is named: {alerts:?}");
    assert_eq!(alerts[0]["stateReadable"], false);
    assert_eq!(markers_of(&rig, &old.id).await, 0, "no pair is known, so no episode is bounded");
    recycling.stop().await;
}

#[tokio::test]
async fn an_unreadable_log_and_an_unwritable_alert_refuse_and_say_both() {
    let rig = rig_in("owed-unreadable-unwritable", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let row = format!(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json) VALUES ('malformed', '2026-01-01T00:00:00.000Z', '{}', 'note', 'not json')",
        old.id
    );
    sql(&rig, &row).await;
    sql(&rig, REFUSE_ALERT).await;
    let recycling = recycler(&rig);
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("both unwritable"), "{message}");
    recycling.stop().await;
}

async fn markers_of(rig: &Rig, old: &str) -> usize {
    events_of(rig, "recycle_self_recycle_blocked", old).await.iter().filter(|d| d["proceeded"] == true).count()
}

/// The bound is per episode, and an episode ends only with the recycle that proceeded past it: the alert is filed once and stands, so it bounds nothing
/// (a third episode used to proceed with no refusal at all). Three episodes, each refused three times and then let through, with one alert in all.
/// Each proceeded recycle leaves a live, never-ready successor whose settle would file its own timeout alert at the default bound: a slow host must not make the
/// alert count depend on how long the test ran.
const NO_SETTLE_TIMEOUT: (&str, &str) = ("LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS", "3600000");

#[tokio::test]
async fn every_episode_of_a_reopened_pair_gets_a_fresh_three_refusals_and_no_second_alert() {
    let rig = rig_in("owed-reopened", &[FAST[0], FAST[1], FAST[2], NO_SETTLE_TIMEOUT], false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for episode in 1..=3 {
        for refusal in 1..=3 {
            let message = refused(&recycling, &old.id).await;
            assert!(message.contains(&format!("(refusal {refusal} of 3)")), "episode {episode}: the pair counts from one: {message}");
        }
        let later = recycling.recycle_manager(&old.id, "the handoff").await.expect("the fourth proceeds").new_manager_session_id;
        assert_eq!(markers_of(&rig, &old.id).await, episode, "one marker per proceeded episode");
        assert_eq!(events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(), 1, "one open alert per pair");
        // PLANTED: the successor that superseded the pair loses its link, as a reclaim of it does.
        rig.store.recycle_claim_reclaim(old.id.clone(), later, "retired".to_owned()).await.unwrap();
    }
    recycling.stop().await;
}

/// S6, case 1: an alert filed while ANOTHER pair refuses is no boundary and the recycle did not proceed, so no marker is written: the first pair's count
/// stands and it is not refused more than three times in all.
#[tokio::test]
async fn an_alert_filed_while_another_pair_refuses_does_not_reset_the_count() {
    let rig = rig_in("owed-alert-while-another-refuses", &FAST, false).await;
    let (old, first) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    second_owed_pair(&rig, &old.id).await;
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    assert_eq!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await.len(),
        1,
        "the first pair's alert was filed while the second refused"
    );
    assert_eq!(markers_of(&rig, &old.id).await, 0, "no recycle proceeded, so no pair has a boundary");
    let blocked = events_of(&rig, "recycle_self_recycle_blocked", &old.id).await;
    assert_eq!(
        blocked.iter().filter(|d| d["owedSuccessorId"] == first.as_str()).count(),
        3,
        "three refusals of the first pair in all: {blocked:?}"
    );
    let proceeded = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(proceeded.is_ok(), "both pairs are past their bound now: {proceeded:?}");
    assert_eq!(markers_of(&rig, &old.id).await, 2, "one boundary per pair, written once the recycle proceeded");
    recycling.stop().await;
}

/// T2: every pair's marker is written in one transaction, so a marker that fails for one pair leaves no other pair's episode ended by a recycle that refused.
#[tokio::test]
async fn a_marker_that_fails_for_one_pair_ends_no_pairs_episode() {
    let rig = rig_in("owed-markers-one-transaction", &FAST, false).await;
    let (old, _first) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    second_owed_pair(&rig, &old.id).await;
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    sql(
        &rig,
        "CREATE TRIGGER judge_marker_second BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_self_recycle_blocked' AND json_extract(NEW.detail_json, '$.proceeded') = 1 AND json_extract(NEW.detail_json, '$.owedSuccessorId') = 'second' BEGIN SELECT RAISE(ABORT, 'planted'); END",
    )
    .await;
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("could not be written"), "{message}");
    assert_eq!(markers_of(&rig, &old.id).await, 0, "the first pair's marker went with the second's failure");
    recycling.stop().await;
}

/// S6, case 2: the proceed is recorded and then the guard or the start fails before a successor is linked. The count resets (bounded, never stuck), and the
/// next recycle is refused from refusal 1 again.
#[tokio::test]
async fn a_proceed_whose_start_fails_resets_the_count() {
    let rig = rig_in("owed-proceed-start-fails", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    sql(
        &rig,
        "CREATE TRIGGER judge_start BEFORE INSERT ON sessions WHEN NEW.recycled_from IS NOT NULL BEGIN SELECT RAISE(ABORT, 'planted'); END",
    )
    .await;
    let failed = recycling.recycle_manager(&old.id, "the handoff").await;
    assert!(matches!(&failed, Err(error) if !matches!(error, RecycleError::Refused(_))), "the start failed after the proceed: {failed:?}");
    assert_eq!(markers_of(&rig, &old.id).await, 1, "the proceed was recorded before the start");
    let message = refused(&recycling, &old.id).await;
    assert!(message.contains("(refusal 1 of 3)"), "a recycle that proceeded and did not start ends the episode: {message}");
    recycling.stop().await;
}

/// A refusal whose timestamp sorts before the marker but which was appended after it still counts: the order is the log's, not the wall clock's (S5).
#[tokio::test]
async fn a_refusal_stamped_earlier_than_the_marker_but_appended_after_it_is_counted() {
    let rig = rig_in("owed-clock-order", &FAST, false).await;
    let (old, _fresh) = claimed_but_unfinished(&rig).await;
    let recycling = recycler(&rig);
    for _ in 0..3 {
        refused(&recycling, &old.id).await;
    }
    let later = recycling.recycle_manager(&old.id, "the handoff").await.expect("the fourth proceeds").new_manager_session_id;
    // PLANTED: a clock that stepped forward stamped the marker later than everything filed after it.
    sql(&rig, "UPDATE orchestration_events SET ts = '2999-01-01T00:00:00.000Z' WHERE kind = 'recycle_self_recycle_blocked' AND json_extract(detail_json, '$.proceeded') = 1").await;
    rig.store.recycle_claim_reclaim(old.id.clone(), later, "retired".to_owned()).await.unwrap();
    for refusal in 1..=2 {
        let message = refused(&recycling, &old.id).await;
        assert!(
            message.contains(&format!("(refusal {refusal} of 3)")),
            "the refusals filed after the marker are counted whatever their stamp: {message}"
        );
    }
    recycling.stop().await;
}

/// A pair a later successor's loss reopened is finished with a nudge that does not present the earlier death as fresh news.
#[tokio::test]
async fn the_nudge_of_a_reopened_pair_names_the_lost_replacement() {
    let rig = rig_in("owed-reopened-nudge", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    // PLANTED: the replacement was minted and lost its link through a reclaim.
    successor_row(&rig, "replacement", &old.id).await;
    rig.store.recycle_claim_reclaim(old.id.clone(), "replacement".to_owned(), "retired".to_owned()).await.unwrap();
    let text = reopened_nudge(&rig, &old.id, &fresh).await;
    assert!(text.contains(short(&fresh)) && text.contains(short("replacement")), "{text}");
}

async fn successor_row(rig: &Rig, id: &str, old: &str) {
    let row = format!(
        "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, created_at, last_activity, role, recycled_from)
         VALUES ('{id}', 'p', 'a', '/w', 'exited', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'manager', '{old}')"
    );
    sql(rig, &row).await;
}

/// PLANTED: the halted reconcile's cut of `successor`'s link, which leaves the halt event and no retirement of it (the late retirement failed).
async fn halted_reconcile_cuts(rig: &Rig, old: &str, successor: &str) {
    let halt = loom_store::EventInput {
        worker_session_id: Some(old.to_owned()),
        ..crate::recover::late::shared::event(successor, "recycle_ownership_transfer_failed", json!({ "gen": 2 }))
    };
    rig.store.event_append(halt).await.unwrap();
    rig.store.recycle_reparent_halted_lineage(successor.to_owned(), old.to_owned()).await.unwrap();
}

async fn reopened_nudge(rig: &Rig, old: &str, fresh: &str) -> String {
    let finishing = recycler(rig);
    assert_eq!(finishing.finish_hand_back(old, fresh).await.unwrap(), crate::recycle::Finish::Done);
    finishing.stop().await;
    let nudges = queued_for(rig, old).await;
    let reopened = nudges.iter().find(|(text, ..)| text.contains("is back on you because its replacement"));
    assert!(reopened.is_some(), "the reopened nudge was filed: {nudges:?}");
    reopened.map(|nudge| nudge.0.clone()).unwrap_or_default()
}

/// S2: the pair was reopened by the halted reconcile (no retirement event of the replacement exists), and the nudge still names the replacement.
#[tokio::test]
async fn the_nudge_of_a_pair_the_halted_reconcile_reopened_names_the_lost_replacement() {
    let rig = rig_in("owed-reopened-halted", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    successor_row(&rig, "replacement", &old.id).await;
    halted_reconcile_cuts(&rig, &old.id, "replacement").await;
    let text = reopened_nudge(&rig, &old.id, &fresh).await;
    assert!(text.contains(short(&fresh)) && text.contains(short("replacement")), "{text}");
}

/// S2: reopened twice (g1 by a reclaim, g2 by the halted reconcile), the nudge names the latest replacement, g2.
#[tokio::test]
async fn the_nudge_of_a_pair_reopened_twice_names_the_latest_replacement() {
    let rig = rig_in("owed-reopened-twice", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    successor_row(&rig, "g1-first", &old.id).await;
    rig.store.recycle_claim_reclaim(old.id.clone(), "g1-first".to_owned(), "retired".to_owned()).await.unwrap();
    successor_row(&rig, "g2-later", &old.id).await;
    halted_reconcile_cuts(&rig, &old.id, "g2-later").await;
    let text = reopened_nudge(&rig, &old.id, &fresh).await;
    assert!(text.contains("g2-later") && !text.contains("g1-first"), "{text}");
}

/// The boot scope is decided by the log's order: a pre-boot retirement whose wall-clock stamp is AFTER the boot instant still gets it.
#[tokio::test]
async fn a_pre_boot_pair_whose_timestamp_is_later_than_the_boot_still_gets_the_boot_scope() {
    let rig = rig_in("owed-clock-step", &FAST, false).await;
    let (old, fresh) = claimed_but_unfinished(&rig).await;
    // PLANTED: a clock that stepped forward stamped the pre-boot retirement later than the boot instant.
    sql(&rig, "UPDATE orchestration_events SET ts = '2999-01-01T00:00:00.000Z' WHERE kind = 'recycle_successor_retired'").await;
    sql(&rig, UNPLANT_QUESTIONS).await;
    let boot = recycler_booted_after_the_test_began(&rig).await;
    assert_eq!(boot.finish_hand_back(&old.id, &fresh).await.unwrap(), crate::recycle::Finish::Done);
    let recovered = events_of(&rig, "recycle_fleet_recovered", &old.id).await;
    assert!(recovered[0].get("exitedWorkers").is_some(), "the boot scope names its exited workers: {recovered:?}");
    boot.stop().await;
}
