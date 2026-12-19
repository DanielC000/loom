//! What a resume does for a PARKED worker, a retired one and one that is not: the park's own wake, the unpark event, the narrow retirement lift,
//! and the claim each caller makes. Over the real service, registry, store and prepare step (card 2fbc4cf3).

use loom_session::ClaimRefusal;
use loom_store::WakeRow;
use serde_json::json;

use super::*;

pub(super) fn worker_of(rig: &Rig, id: &str, manager: &str, task: Option<&str>) -> Session {
    let mut session = row(rig, id, Some("worker"));
    session.parent_session_id = Some(manager.to_owned());
    session.task_id = task.map(str::to_owned);
    session
}

pub(super) fn wake_row(id: &str, session: &str) -> WakeRow {
    WakeRow {
        id: id.to_owned(),
        session_id: session.to_owned(),
        wake_at: "2999-01-01T00:00:00.000Z".to_owned(),
        note: format!("note {id}"),
        created_at: "2026-12-01T00:00:00.000Z".to_owned(),
        route: None,
    }
}

/// Parks `id` the way the park tools do: its own wake is scheduled and the `worker_parked` event names it.
pub(super) async fn park(rig: &Rig, id: &str, manager: &str, task: Option<&str>, own_wake: Option<&str>) {
    if let Some(wake) = own_wake {
        rig.store.wake_insert(wake_row(wake, id)).await.unwrap();
    }
    let event = EventInput {
        manager_session_id: manager.to_owned(),
        kind: "worker_parked".to_owned(),
        detail: json!({ "source": "manager", "wakeId": own_wake, "wakeAt": null }),
        worker_session_id: Some(id.to_owned()),
        task_id: task.map(str::to_owned),
    };
    rig.store.event_append(event).await.unwrap();
}

pub(super) async fn event_rows(rig: &Rig, kind: &str) -> Vec<loom_contract::event::OrchestrationEvent> {
    rig.store.events_since(0, 1000).await.unwrap().into_iter().map(|row| row.event).filter(|event| event.kind == kind).collect()
}

/// The manager `m1` the workers above belong to, as a row: a capacity is read off it and its project.
pub(super) async fn manager(rig: &Rig) {
    seed(rig, row(rig, "m1", Some("manager"))).await;
}

/// Seats `count` live workers under manager `m1` (a plain resume holds its row's own manager), each on a task of its own.
pub(super) async fn fill(rig: &Rig, count: usize) {
    for n in 0..count {
        let id = format!("seat{n}");
        seed(rig, worker_of(rig, &id, "m1", None)).await;
        rig.svc.resume(&id, auto()).await.unwrap();
    }
}

#[tokio::test]
async fn a_resume_of_a_parked_worker_ends_the_park_and_deletes_its_own_wake_and_no_other() {
    let rig = rig("park-unpark").await;
    seed(&rig, worker_of(&rig, "w1", "m1", Some("t1"))).await;
    park(&rig, "w1", "m1", Some("t1"), Some("park-wake")).await;
    rig.store.wake_insert(wake_row("wake-me", "w1")).await.unwrap();
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap());
    rig.svc.resume("w1", auto()).await.unwrap();
    assert_eq!(
        rig.store.wake_get("park-wake".to_owned()).await.unwrap(),
        None,
        "a park's own wake must not nudge a worker that is no longer parked"
    );
    assert!(rig.store.wake_get("wake-me".to_owned()).await.unwrap().is_some(), "the worker's own wake_me stays");
    let unparked = event_rows(&rig, "worker_unparked").await;
    assert_eq!(unparked.len(), 1);
    assert_eq!(
        (
            unparked[0].manager_session_id.as_str(),
            unparked[0].worker_session_id.as_deref(),
            unparked[0].task_id.as_deref(),
            unparked[0].detail.clone()
        ),
        ("m1", Some("w1"), Some("t1"), Some(json!({ "reason": "resume" })))
    );
    assert!(!rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap(), "the epoch ended");
}

#[tokio::test]
async fn a_resume_that_fails_leaves_the_worker_parked_with_its_wake() {
    let rig = rig("park-failed").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    park(&rig, "w1", "m1", None, Some("park-wake")).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    assert!(rig.svc.resume("w1", auto()).await.is_err());
    assert!(rig.store.wake_get("park-wake".to_owned()).await.unwrap().is_some(), "decision e6277d9c: a failed resume stays parked");
    assert!(event_rows(&rig, "worker_unparked").await.is_empty());
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap());
}

#[tokio::test]
async fn a_resume_of_a_worker_that_is_not_parked_files_no_unpark_and_deletes_no_wake() {
    let rig = rig("park-not-parked").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    rig.store.wake_insert(wake_row("wake-me", "w1")).await.unwrap();
    rig.svc.resume("w1", auto()).await.unwrap();
    assert!(rig.store.wake_get("wake-me".to_owned()).await.unwrap().is_some());
    assert!(event_rows(&rig, "worker_unparked").await.is_empty());
}

#[tokio::test]
async fn only_a_worker_can_be_parked_so_a_manager_resume_files_no_unpark() {
    let rig = rig("park-manager").await;
    seed(&rig, row(&rig, "m9", Some("manager"))).await;
    park(&rig, "m9", "m1", None, None).await;
    rig.svc.resume("m9", auto()).await.unwrap();
    assert!(event_rows(&rig, "worker_unparked").await.is_empty());
}

async fn retire(rig: &Rig, id: &str) {
    let event = EventInput {
        manager_session_id: "m1".to_owned(),
        kind: "worker_retired".to_owned(),
        worker_session_id: Some(id.to_owned()),
        ..EventInput::default()
    };
    rig.store.event_append(event).await.unwrap();
}

#[tokio::test]
async fn the_narrow_retirement_lift_passes_only_the_retirement_and_says_who_lifted_it() {
    let rig = rig("lift").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    retire(&rig, "w1").await;
    let lifting = ResumeOpts { lift_worker_retirement: true, ..ResumeOpts::default() };
    rig.backend.fail.store(true, Ordering::SeqCst);
    assert!(rig.svc.resume("w1", lifting).await.is_err());
    assert!(event_rows(&rig, "worker_retirement_lifted").await.is_empty(), "a failed resume re-arms nothing");
    rig.backend.fail.store(false, Ordering::SeqCst);
    rig.svc.resume("w1", lifting).await.unwrap();
    let lifted = event_rows(&rig, "worker_retirement_lifted").await;
    assert_eq!(lifted.len(), 1);
    assert_eq!(lifted[0].detail, Some(json!({ "reason": "manager_worker_resume" })));
}

#[tokio::test]
async fn the_human_override_keeps_its_own_lift_reason() {
    let rig = rig("lift-human").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    retire(&rig, "w1").await;
    rig.svc.resume("w1", human()).await.unwrap();
    let lifted = event_rows(&rig, "worker_retirement_lifted").await;
    assert_eq!(lifted.iter().map(|event| event.detail.clone()).collect::<Vec<_>>(), [Some(json!({ "reason": "allow_superseded_resume" }))]);
}

#[tokio::test]
async fn a_worker_that_was_never_retired_files_no_lift_and_an_automatic_resume_cannot_lift() {
    let rig = rig("lift-none").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    let lifting = ResumeOpts { lift_worker_retirement: true, ..ResumeOpts::default() };
    rig.svc.resume("w1", lifting).await.unwrap();
    assert!(event_rows(&rig, "worker_retirement_lifted").await.is_empty(), "nothing was retired, so nothing is lifted");
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    retire(&rig, "w2").await;
    let error = rig.svc.resume("w2", auto()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::WorkerRetired), "{error:?}");
}

#[tokio::test]
async fn the_narrow_lift_never_passes_a_recycle() {
    let rig = rig("lift-recycled").await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    let mut successor = worker_of(&rig, "w2", "m1", None);
    successor.recycled_from = Some("w1".to_owned());
    seed(&rig, successor).await;
    retire(&rig, "w1").await;
    let lifting = ResumeOpts { lift_worker_retirement: true, ..ResumeOpts::default() };
    let error = rig.svc.resume("w1", lifting).await.expect_err("refused");
    assert!(matches!(error, ResumeError::Recycled), "{error:?}");
    assert!(event_rows(&rig, "worker_retirement_lifted").await.is_empty());
}

#[tokio::test]
async fn at_a_full_cap_a_park_wake_defers_a_managers_resume_is_refused_and_a_plain_resume_is_not_counted() {
    let rig = rig("caps").await;
    fill(&rig, 3).await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    park(&rig, "w1", "m1", None, None).await;

    let waking = ResumeOpts { claim: ResumeClaim::ParkWake, ..ResumeOpts::default() };
    let Err(ResumeError::Claim(deferred)) = rig.svc.resume("w1", waking).await else { panic!("a park wake at a full cap is refused") };
    assert_eq!(deferred.kind, ClaimRefusal::CapFull { cap: 3 });
    assert_eq!(deferred.message(), "park wake deferred: worker cap full");
    assert!(deferred.transient, "a full cap defers the wake");

    let manager = ResumeOpts { claim: ResumeClaim::WorkerResume, ..ResumeOpts::default() };
    let Err(ResumeError::Claim(refused)) = rig.svc.resume("w1", manager).await else { panic!("worker_resume at a full cap is refused") };
    assert_eq!(refused.message(), "worker concurrency cap reached (3); retry when a slot frees (a resume is not queued)");
    assert!(!refused.transient, "a manager's resume is refused for good, never queued");

    assert_eq!(get(&rig, "w1").await.process_state, "exited", "a refused claim puts the row back exactly as it was");
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap(), "and the worker is still parked");
    rig.svc.resume("w1", auto()).await.unwrap();
}

#[tokio::test]
async fn the_capacity_read_counts_what_the_claim_counts() {
    let rig = rig("capacity").await;
    let none = rig.svc.worker_capacity("m1").await.unwrap();
    assert!(
        (none.cap.0, none.live, none.seats, none.is_full()) == (0.0, 0, 0, true),
        "a manager that does not resolve has no seat to give"
    );
    manager(&rig).await;
    fill(&rig, 2).await;
    let two = rig.svc.worker_capacity("m1").await.unwrap();
    assert_eq!((two.cap.0, two.live, two.seats, two.is_full()), (3.0, 2, 2, false));
    fill_more(&rig).await;
    assert!(rig.svc.worker_capacity("m1").await.unwrap().is_full());
}

async fn fill_more(rig: &Rig) {
    seed(rig, worker_of(rig, "more", "m1", None)).await;
    rig.svc.resume("more", auto()).await.unwrap();
}

#[test]
fn a_configured_cap_becomes_a_slot_count_the_way_the_reference_judges_it() {
    assert_eq!((worker_limit(3.0), worker_limit(2.5), worker_limit(1.0)), (3, 3, 1), "a fraction rounds up: 2 seats of 2.5 leave room");
    assert_eq!((worker_limit(0.0), worker_limit(-1.0), worker_limit(f64::NAN)), (0, 0, 0), "nothing is admitted");
    assert_eq!(worker_limit(f64::INFINITY), usize::MAX);
}
