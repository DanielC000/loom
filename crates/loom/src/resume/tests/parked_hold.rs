//! A session resumed over a parked row (by a human resume and by the boot fleet resume) holds its queue until the watcher's resume (card 743b1d7c).

use loom_session::{EnqueueOutcome, Kind, Queued};
use tokio_util::sync::CancellationToken;

use super::*;

const PARKED: &str = "2999-01-01T00:00:00.000Z";

async fn parked_row(rig: &Rig, id: &str, parked: bool) {
    let mut session = row(rig, id, Some("worker"));
    session.rate_limited_until = parked.then(|| PARKED.to_owned());
    session.rate_limit_deadline = parked.then(|| PARKED.to_owned());
    seed(rig, session).await;
}

async fn held_then_released(rig: &Rig, id: &str) {
    let handle = rig.svc.inner.start.registry().get(id).expect("the resumed session is in the registry");
    handle.mark_ready().await.unwrap();
    assert!(handle.snapshot().rate_limited, "the resumed actor holds from its start");
    let queued = handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert!(matches!(queued, EnqueueOutcome::Queued { .. }), "{queued:?}");
    assert!(rig.backend.fake.handle(0).unwrap().written().is_empty(), "nothing was written into the possibly capped account");
    assert!(handle.resume_after_rate_limit().await.unwrap());
    let child = rig.backend.fake.handle(0).unwrap();
    let mut written: Vec<Vec<u8>> = Vec::new();
    until("the held input to be written after the watcher's resume", || {
        written.extend(child.written());
        written.iter().any(|chunk| chunk.as_slice() == b"held")
    })
    .await;
}

#[tokio::test]
async fn a_human_resume_of_a_parked_row_starts_held() {
    let rig = rig("hold-resume-parked").await;
    parked_row(&rig, "s1", true).await;
    rig.svc.resume("s1", human()).await.unwrap();
    held_then_released(&rig, "s1").await;
}

#[tokio::test]
async fn a_human_resume_of_an_unparked_row_drains_at_once() {
    let rig = rig("hold-resume-unparked").await;
    parked_row(&rig, "s1", false).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let handle = rig.svc.inner.start.registry().get("s1").expect("the resumed session is in the registry");
    handle.mark_ready().await.unwrap();
    assert!(!handle.snapshot().rate_limited);
    assert_eq!(handle.enqueue(Queued::new("now", Kind::Agent), false).await.unwrap(), EnqueueOutcome::HandedOff);
}

#[tokio::test]
async fn the_boot_fleet_resume_of_a_parked_row_starts_held() {
    let rig = rig("hold-fleet-parked").await;
    parked_row(&rig, "w1", true).await;
    let entry = FleetEntry { session_id: "w1".to_owned(), role: Some(SessionRole::Worker) };
    let report = resume_fleet(&rig.svc, &[entry], RetryPolicy::default(), &CancellationToken::new()).await;
    assert_eq!(report.resumed, ["w1".to_owned()], "{report:?}");
    held_then_released(&rig, "w1").await;
}
