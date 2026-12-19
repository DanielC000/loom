//! A session started over a parked row holds its queue until the watcher resumes it (card 743b1d7c).

use loom_gateway::UsageControl;
use loom_session::EnqueueOutcome;

use super::*;
use crate::rate_limit::{NoCapQueue, RegistryHost, UsageClear};

const PARKED_PAST: &str = "2020-01-01T00:00:00.000Z";
const PARKED_FUTURE: &str = "2999-01-01T00:00:00.000Z";

fn nullable(value: Option<&str>) -> String {
    value.map_or_else(|| "NULL".to_owned(), |v| format!("'{v}'"))
}

/// A `live` row (the state the resume door's flip leaves) with the given park and deadline.
async fn seed_row(store: &Store, id: &str, until: Option<&str>, deadline: Option<&str>) {
    let sql = format!(
        "INSERT OR IGNORE INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
         INSERT OR IGNORE INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
         INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity, rate_limited_until, rate_limit_deadline)
         VALUES ('{id}', 'p', 'a', '/w', 'live', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', {}, {});",
        nullable(until),
        nullable(deadline)
    );
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await.unwrap();
}

async fn ready_handle(rig: &Rig, id: &str) -> loom_session::SessionHandle {
    let handle = rig.start.start_claude_session(resolved(&rig.fx, id, "tok-1")).await.unwrap();
    handle.mark_ready().await.unwrap();
    handle
}

#[tokio::test]
async fn a_parked_row_starts_held_and_drains_only_at_the_watchers_resume() {
    let rig = rig("hold-parked").await;
    seed_row(&rig.store, "s1", Some(PARKED_FUTURE), Some(PARKED_FUTURE)).await;
    let handle = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.unwrap();
    assert!(handle.snapshot().rate_limited, "the published hold is there from the start, before any state change publishes it");
    handle.mark_ready().await.unwrap();
    let queued = handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert!(matches!(queued, EnqueueOutcome::Queued { .. }), "{queued:?}");
    assert!(rig.backend.handle(0).unwrap().written().is_empty(), "nothing reached the capped account's engine");
    assert!(handle.resume_after_rate_limit().await.unwrap());
    assert!(!handle.snapshot().rate_limited);
    assert_eq!(turn_texts(&rig, 0, 1).await, ["held"], "the held input goes out once the watcher resumes the session");
}

#[tokio::test]
async fn an_unparked_row_starts_unheld_and_drains_at_once() {
    let rig = rig("hold-unparked").await;
    seed_row(&rig.store, "s1", None, None).await;
    let handle = ready_handle(&rig, "s1").await;
    assert!(!handle.snapshot().rate_limited);
    let handed = handle.enqueue(Queued::new("now", Kind::Agent), false).await.unwrap();
    assert_eq!(handed, EnqueueOutcome::HandedOff);
    assert_eq!(turn_texts(&rig, 0, 1).await, ["now"]);
}

#[tokio::test]
async fn a_park_whose_instant_has_passed_still_holds_at_the_start() {
    let rig = rig("hold-past").await;
    seed_row(&rig.store, "s1", Some(PARKED_PAST), Some(PARKED_FUTURE)).await;
    let handle = ready_handle(&rig, "s1").await;
    assert!(handle.snapshot().rate_limited);
    let queued = handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert!(matches!(queued, EnqueueOutcome::Queued { .. }), "{queued:?}");
}

/// The watcher's `finish_resume` waits for an idle, unheld session, so a deadline with no park (the park was already cleared) must not hold.
#[tokio::test]
async fn a_deadline_with_no_park_does_not_hold() {
    let rig = rig("hold-deadline-only").await;
    seed_row(&rig.store, "s1", None, Some(PARKED_FUTURE)).await;
    let handle = ready_handle(&rig, "s1").await;
    assert!(!handle.snapshot().rate_limited);
    let handed = handle.enqueue(Queued::new("now", Kind::Agent), false).await.unwrap();
    assert_eq!(handed, EnqueueOutcome::HandedOff);
}

#[tokio::test]
async fn a_row_that_cannot_be_read_refuses_the_start_instead_of_guessing_the_hold() {
    let rig = rig("hold-unreadable").await;
    rig.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE sessions RENAME TO sessions_gone")?)).await.unwrap();
    let refused = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::Row(_)), "{refused:?}");
    assert_eq!(rig.backend.spawns(), 0, "no engine was started");
    assert_eq!(files_in(&rig), 0);
}

/// Starts `s1` over a parked row and stops at the one moment its spawn is in flight: the row was read (parked), and no clear can reach an actor yet.
async fn start_in_flight(
    rig: &Rig,
) -> (tokio::task::JoinHandle<Result<loom_session::SessionHandle, ClaudeStartError>>, std::sync::mpsc::Sender<bool>) {
    seed_row(&rig.store, "s1", Some(PARKED_FUTURE), Some(PARKED_FUTURE)).await;
    let (start, reached, verdict) = gated(rig);
    let fx = Arc::clone(&rig.fx);
    let task = tokio::spawn(async move { start.start_claude_session(resolved(&fx, "s1", "tok-1")).await });
    within("the spawn to begin", reached.notified()).await;
    assert!(rig.start.registry.get("s1").is_none(), "the slot is still starting, so a clear cannot find an actor");
    (task, verdict)
}

fn usage_clear(rig: &Rig) -> UsageClear<RegistryHost> {
    let usage = Arc::new(ClaudeUsageFile::new(&rig.fx.scratch.path().join("home"), 12));
    UsageClear::new(rig.store.clone(), RegistryHost::new(&rig.start.registry, Arc::new(NoCapQueue)), usage)
}

async fn a_clear_that_lands_during_the_start_still_frees_the_session(name: &str, global: bool) {
    let rig = rig(name).await;
    let (task, verdict) = start_in_flight(&rig).await;
    let clear = usage_clear(&rig);
    if global {
        clear.clear_hold().await.unwrap();
    } else {
        clear.clear_session("s1".to_owned()).await.unwrap();
    }
    let row = rig.store.session_get("s1".to_owned()).await.unwrap().expect("the row");
    assert_eq!(row.rate_limited_until, None, "the clear lifted the park in the row");
    verdict.send(true).unwrap();
    let handle = task.await.unwrap().unwrap();
    handle.mark_ready().await.unwrap();
    handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert_eq!(
        turn_texts(&rig, 0, 1).await,
        [loom_session::RATE_LIMIT_NO_REPLAY_NOTE],
        "the start's lift has no turn to replay, so the session is told so first, as after any restart of a parked session"
    );
    handle.turn_completed().await.unwrap();
    assert_eq!(
        turn_texts(&rig, 0, 1).await,
        ["held"],
        "and the input drains behind it: the start lifted the hold the clear could not reach"
    );
    assert!(!handle.snapshot().rate_limited);
}

#[tokio::test]
async fn a_session_clear_that_lands_during_the_start_still_frees_the_session() {
    a_clear_that_lands_during_the_start_still_frees_the_session("hold-race-session", false).await;
}

#[tokio::test]
async fn a_global_clear_hold_that_lands_during_the_start_still_frees_the_session() {
    a_clear_that_lands_during_the_start_still_frees_the_session("hold-race-global", true).await;
}

/// A bail that lands during the start nulls the park and stamps the bail marker, as a clear does for the park: the start's re-check frees the session
/// (the held input still drains: the residual of 743b1d7c, product decision 1dc8bb2f), but never sends the no-replay note into an account whose
/// auto-resume was just abandoned.
#[tokio::test]
async fn a_bail_that_lands_during_the_start_frees_the_session_without_the_no_replay_note() {
    let rig = rig("hold-race-bail").await;
    let (task, verdict) = start_in_flight(&rig).await;
    rig.store.session_set_rate_limited_until("s1".to_owned(), None, None).await.unwrap();
    rig.store.session_set_rate_limit_bailed_at("s1".to_owned(), Some("2026-12-02T12:00:00.000Z".to_owned())).await.unwrap();
    verdict.send(true).unwrap();
    let handle = task.await.unwrap().unwrap();
    handle.mark_ready().await.unwrap();
    handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert_eq!(
        turn_texts(&rig, 0, 1).await,
        ["held"],
        "the input is the first turn written: the note, queued during the start, would have gone ahead of it"
    );
    assert!(!handle.snapshot().rate_limited, "the hold is lifted");
}

/// The re-check's lift can find the hold already gone (a human clear or the watcher won the race after the handle was registered). The drain it then
/// does is redundant: it sends nothing a drain had not, and a message queued behind a turn in flight stays queued and goes out once.
#[tokio::test]
async fn a_lift_that_finds_the_hold_already_gone_drains_nothing_extra() {
    let rig = rig("hold-already-lifted").await;
    seed_row(&rig.store, "s1", None, None).await;
    let handle = ready_handle(&rig, "s1").await;
    assert_eq!(handle.enqueue(Queued::new("first", Kind::Agent), false).await.unwrap(), EnqueueOutcome::HandedOff);
    let queued = handle.enqueue(Queued::new("behind", Kind::Agent), false).await.unwrap();
    assert!(matches!(queued, EnqueueOutcome::Queued { .. }), "{queued:?}");
    rig.start.lift_cleared_hold(&handle, "s1").await;
    assert_eq!(turn_texts(&rig, 0, 1).await, ["first"], "the drain does not write over the turn in flight");
    handle.turn_completed().await.unwrap();
    assert_eq!(turn_texts(&rig, 0, 1).await, ["behind"], "and the queued message goes out once, after it");
}

#[tokio::test]
async fn a_park_that_cannot_be_read_again_after_the_start_keeps_the_hold() {
    let rig = rig("hold-race-unreadable").await;
    let (task, verdict) = start_in_flight(&rig).await;
    rig.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE sessions RENAME TO sessions_gone")?)).await.unwrap();
    verdict.send(true).unwrap();
    let handle = task.await.unwrap().unwrap();
    handle.mark_ready().await.unwrap();
    assert!(handle.snapshot().rate_limited, "a failed re-read keeps the hold: fail closed on spend");
    let queued = handle.enqueue(Queued::new("held", Kind::Agent), false).await.unwrap();
    assert!(matches!(queued, EnqueueOutcome::Queued { .. }), "{queued:?}");
}
