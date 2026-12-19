use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use loom_contract::session::Session;
use serde_json::json;

use crate::fixture::{rig, rig_with, send, LOOPBACK};
use crate::pause_latch::PauseLatch;
use crate::{ControlFuture, ResumeFailure, SessionControl, StartFailure, StartKind};

async fn call(rig: &crate::fixture::Rig, method: &str, path: &str, body: &str) -> (StatusCode, String) {
    let (status, _, text) = rig.call_full(method, path, &[], body).await;
    (status, text)
}

#[tokio::test]
async fn pause_with_no_body_or_a_null_or_absent_scope_latches_the_global_scope_and_answers_the_scopes() {
    let rig = rig().await;
    for body in ["", "{}", r#"{"scope":null}"#, "null", "[1]", r#""text""#] {
        rig.state.orchestration.pause.resume("global");
        let (status, text) = call(&rig, "POST", "/api/orchestration/pause", body).await;
        assert_eq!((status, text.as_str()), (StatusCode::OK, r#"{"ok":true,"pausedScopes":["global"]}"#), "body {body:?}");
    }
}

#[tokio::test]
async fn pause_and_resume_work_on_a_named_scope_and_answer_every_scope_still_held_in_order() {
    let rig = rig().await;
    let (_, text) = call(&rig, "POST", "/api/orchestration/pause", r#"{"scope":"m1"}"#).await;
    assert_eq!(text, r#"{"ok":true,"pausedScopes":["m1"]}"#);
    let (_, text) = call(&rig, "POST", "/api/orchestration/pause", "{}").await;
    assert_eq!(text, r#"{"ok":true,"pausedScopes":["m1","global"]}"#);
    let (_, text) = call(&rig, "POST", "/api/orchestration/resume", r#"{"scope":"m1"}"#).await;
    assert_eq!(text, r#"{"ok":true,"pausedScopes":["global"]}"#, "only m1 was resumed");
    let (_, text) = call(&rig, "POST", "/api/orchestration/resume", "").await;
    assert_eq!(text, r#"{"ok":true,"pausedScopes":[]}"#, "no body resumes the global scope");
}

#[tokio::test]
async fn an_empty_string_scope_is_a_scope_of_its_own_not_the_global_one() {
    let rig = rig().await;
    let (_, text) = call(&rig, "POST", "/api/orchestration/pause", r#"{"scope":""}"#).await;
    assert_eq!(text, r#"{"ok":true,"pausedScopes":[""]}"#, "`??` falls back on null only, never on an empty string");
    assert!(!rig.state.orchestration.pause.is_globally_paused());
}

#[tokio::test]
async fn a_scope_that_is_not_a_string_is_refused_and_latches_nothing() {
    let rig = rig().await;
    for body in [r#"{"scope":5}"#, r#"{"scope":true}"#, r#"{"scope":{"a":1}}"#, r#"{"scope":["m1"]}"#] {
        let (status, _) = call(&rig, "POST", "/api/orchestration/pause", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body {body}");
    }
    assert_eq!(rig.state.orchestration.pause.paused_scopes(), Vec::<String>::new());
}

#[tokio::test]
async fn the_status_names_the_held_scopes_and_whether_the_scheduler_is_enabled_in_that_order() {
    let rig = rig_with(|state| state.orchestration.scheduler_enabled = true).await;
    let (_, text) = call(&rig, "GET", "/api/orchestration/status", "").await;
    assert_eq!(text, r#"{"pausedScopes":[],"schedulerEnabled":true}"#);
    rig.state.orchestration.pause.pause("m1");
    let (status, text) = call(&rig, "GET", "/api/orchestration/status", "").await;
    assert_eq!((status, text.as_str()), (StatusCode::OK, r#"{"pausedScopes":["m1"],"schedulerEnabled":true}"#));
}

#[tokio::test]
async fn pause_and_resume_need_the_loopback_secret_and_a_refused_call_changes_nothing() {
    let rig = rig().await;
    rig.state.orchestration.pause.pause("m1");
    for path in ["/api/orchestration/pause", "/api/orchestration/resume"] {
        let none = send(&rig.router, "POST", path, &[], r#"{"scope":"m1"}"#, Some(LOOPBACK)).await.0;
        assert_eq!(none, StatusCode::UNAUTHORIZED, "{path} with no bearer");
        let wrong =
            send(&rig.router, "POST", path, &[("authorization", "Bearer not-the-secret")], r#"{"scope":"m1"}"#, Some(LOOPBACK)).await.0;
        assert_eq!(wrong, StatusCode::UNAUTHORIZED, "{path} with a wrong bearer");
        let remote = send(&rig.router, "POST", path, &[("authorization", &rig.bearer)], r#"{"scope":"m1"}"#, Some("10.0.0.5:1")).await.0;
        assert_eq!(remote, StatusCode::FORBIDDEN, "{path} from a non-loopback peer");
    }
    assert_eq!(rig.state.orchestration.pause.paused_scopes(), ["m1"], "no refused call paused or resumed anything");
}

/// A session layer whose kill-all records whether the global pause was already latched when it was called, and answers `answer`.
struct Killer {
    latch: Arc<PauseLatch>,
    /// Whether the global pause was latched, and the kill epoch, when the kill-all was called.
    paused_at_the_call: Arc<Mutex<Vec<(bool, u64)>>>,
    calls: Arc<AtomicUsize>,
    answer: Result<usize, String>,
}

impl SessionControl for Killer {
    fn kill_all_workers(&self) -> ControlFuture<Result<crate::KillOutcome, String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.paused_at_the_call.lock().unwrap().push((self.latch.is_globally_paused(), self.latch.kill_epoch()));
        let answer = self.answer.clone();
        Box::pin(async move { answer.map(|stopped| crate::KillOutcome { stopped, unverified: Vec::new() }) })
    }

    fn start(&self, _: String, _: StartKind) -> ControlFuture<Result<Session, StartFailure>> {
        Box::pin(async { Err(StartFailure::Unavailable) })
    }

    fn resume(&self, _: String) -> ControlFuture<Result<Session, ResumeFailure>> {
        Box::pin(async { Err(ResumeFailure::Unavailable) })
    }

    fn restore(&self, _: String) -> ControlFuture<Result<(), ResumeFailure>> {
        Box::pin(async { Err(ResumeFailure::Unavailable) })
    }
}

struct KillRig {
    rig: crate::fixture::Rig,
    paused_at_the_call: Arc<Mutex<Vec<(bool, u64)>>>,
    calls: Arc<AtomicUsize>,
}

async fn kill_rig(answer: Result<usize, String>) -> KillRig {
    let (paused_at_the_call, calls) = (Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicUsize::new(0)));
    let rig = rig_with({
        let (paused_at_the_call, calls) = (Arc::clone(&paused_at_the_call), Arc::clone(&calls));
        move |state| {
            let latch = Arc::clone(&state.orchestration.pause);
            state.sessions = Arc::new(Killer { latch, paused_at_the_call, calls, answer });
        }
    })
    .await;
    KillRig { rig, paused_at_the_call, calls }
}

#[tokio::test]
async fn the_kill_latches_the_global_pause_before_the_stop_fan_out_starts_and_answers_the_count() {
    let kill = kill_rig(Ok(3)).await;
    let (status, text) = call(&kill.rig, "POST", "/api/orchestration/kill", "").await;
    assert_eq!((status, text.as_str()), (StatusCode::OK, r#"{"stopped":3}"#));
    assert_eq!(
        *kill.paused_at_the_call.lock().unwrap(),
        [(true, 1)],
        "the pause and the new kill epoch must both be in force before the workers are stopped (card 2f667dc3)"
    );
    assert!(kill.rig.state.orchestration.pause.is_globally_paused(), "the pause stays latched after the kill");
    assert_eq!(kill.rig.state.orchestration.pause.kill_epoch(), 1, "one kill, one epoch");
}

#[tokio::test]
async fn a_kill_whose_rows_cannot_be_read_answers_the_default_500_with_the_pause_already_latched() {
    let kill = kill_rig(Err("boom".to_owned())).await;
    let (status, text) = call(&kill.rig, "POST", "/api/orchestration/kill", "").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(text, r#"{"statusCode":500,"error":"Internal Server Error","message":"boom"}"#);
    assert!(kill.rig.state.orchestration.pause.is_globally_paused(), "the reference latches the pause before anything can fail");
}

#[tokio::test]
async fn a_kill_with_a_body_the_reference_refuses_latches_nothing_and_stops_nothing() {
    let kill = kill_rig(Ok(1)).await;
    for (body, extra) in [("{not json", &[][..]), ("", &[("content-type", "application/json")][..])] {
        let (status, _, text) = kill.rig.call_full("POST", "/api/orchestration/kill", extra, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body {body:?}: {text}");
    }
    assert_eq!(kill.calls.load(Ordering::SeqCst), 0, "a refused body stopped nobody");
    assert!(!kill.rig.state.orchestration.pause.is_globally_paused(), "a refused body paused nothing");
}

#[tokio::test]
async fn a_gateway_with_no_session_layer_refuses_the_kill_with_the_pause_latched() {
    let rig = rig().await;
    let (status, _) = call(&rig, "POST", "/api/orchestration/kill", "").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "a kill that cannot stop anything must not answer a success");
    assert!(rig.state.orchestration.pause.is_globally_paused(), "the pause is latched before the refusal");
}

#[tokio::test]
async fn the_kill_needs_the_loopback_secret_and_a_refused_call_pauses_and_stops_nothing() {
    let kill = kill_rig(Ok(1)).await;
    let rig = &kill.rig;
    let path = "/api/orchestration/kill";
    let none = send(&rig.router, "POST", path, &[], "", Some(LOOPBACK)).await.0;
    assert_eq!(none, StatusCode::UNAUTHORIZED, "no bearer");
    let wrong = send(&rig.router, "POST", path, &[("authorization", "Bearer not-the-secret")], "", Some(LOOPBACK)).await.0;
    assert_eq!(wrong, StatusCode::UNAUTHORIZED, "a wrong bearer");
    let remote = send(&rig.router, "POST", path, &[("authorization", &rig.bearer)], "", Some("10.0.0.5:1")).await.0;
    assert_eq!(remote, StatusCode::FORBIDDEN, "a non-loopback peer");
    assert_eq!(kill.calls.load(Ordering::SeqCst), 0, "a refused call stopped nobody");
    assert!(!rig.state.orchestration.pause.is_globally_paused(), "a refused call paused nothing");
}

#[tokio::test]
async fn the_status_read_needs_no_credential() {
    let rig = rig().await;
    let (status, text) = send(&rig.router, "GET", "/api/orchestration/status", &[], "", Some(LOOPBACK)).await;
    assert_eq!((status, text.as_str()), (StatusCode::OK, r#"{"pausedScopes":[],"schedulerEnabled":false}"#));
}

#[tokio::test]
async fn a_pause_and_a_resume_broadcast_the_status_frame_to_every_fleet_socket() {
    let rig = rig().await;
    rig.state.orchestration.broadcast_changes_to(rig.state.fleet.clone());
    let mut socket = rig.state.fleet.connect().expect("the hub has room");
    // The broadcast is a queue push made before the route answers, so a frame is already queued when `call` returns; a lost one fails, never hangs.
    let mut next = || -> serde_json::Value {
        let frame = socket.frames.try_recv().expect("a frame was queued before the route answered");
        serde_json::from_str(&frame).unwrap()
    };
    assert_eq!(next(), json!({ "t": "hello", "v": 1 }));
    call(&rig, "POST", "/api/orchestration/pause", r#"{"scope":"m1"}"#).await;
    assert_eq!(next(), json!({ "t": "status", "pausedScopes": ["m1"], "schedulerEnabled": false }));
    call(&rig, "POST", "/api/orchestration/resume", r#"{"scope":"m1"}"#).await;
    assert_eq!(next(), json!({ "t": "status", "pausedScopes": [], "schedulerEnabled": false }), "a resume broadcasts too");
}
