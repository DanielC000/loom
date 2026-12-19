use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::json;

use crate::fixture::rig_with;
use crate::{ControlFuture, SessionControl, StartFailure, StartKind, StopMode};

type Stops = Arc<Mutex<Vec<(String, StopMode)>>>;

struct Recording {
    stops: Stops,
    failure: Option<String>,
}

impl SessionControl for Recording {
    fn start(&self, _: String, _: StartKind) -> ControlFuture<Result<loom_contract::session::Session, StartFailure>> {
        Box::pin(async { Err(StartFailure::Unavailable) })
    }

    fn resume(&self, _: String) -> ControlFuture<Result<loom_contract::session::Session, crate::ResumeFailure>> {
        Box::pin(async { Err(crate::ResumeFailure::Unavailable) })
    }

    fn restore(&self, _: String) -> ControlFuture<Result<(), crate::ResumeFailure>> {
        Box::pin(async { Err(crate::ResumeFailure::Unavailable) })
    }

    fn stop(&self, session_id: String, mode: StopMode) -> ControlFuture<Result<(), String>> {
        self.stops.lock().unwrap().push((session_id, mode));
        let failure = self.failure.clone();
        Box::pin(async move { failure.map_or(Ok(()), Err) })
    }
}

async fn stop_with(failure: Option<&str>, path: &str, body: &str) -> ((StatusCode, serde_json::Value), Vec<(String, StopMode)>) {
    let stops = Stops::default();
    let rig = rig_with({
        let stops = Arc::clone(&stops);
        let failure = failure.map(str::to_owned);
        move |state| state.sessions = Arc::new(Recording { stops, failure })
    })
    .await;
    let answer = rig.call("POST", path, body).await;
    let seen = stops.lock().unwrap().clone();
    (answer, seen)
}

#[tokio::test]
async fn only_a_body_mode_of_hard_is_a_hard_stop() {
    let cases = [
        ("", StopMode::Graceful),
        ("{}", StopMode::Graceful),
        (r#"{"mode":"graceful"}"#, StopMode::Graceful),
        (r#"{"mode":"bogus"}"#, StopMode::Graceful),
        (r#"{"mode":"HARD"}"#, StopMode::Graceful),
        (r#"{"mode":true}"#, StopMode::Graceful),
        (r#"["hard"]"#, StopMode::Graceful),
        (r#"{"mode":"hard"}"#, StopMode::Hard),
    ];
    for (body, mode) in cases {
        let (answer, seen) = stop_with(None, "/api/sessions/s1/stop", body).await;
        assert_eq!(answer, (StatusCode::OK, json!({ "ok": true })), "{body}");
        assert_eq!(seen, [("s1".to_owned(), mode)], "{body}");
    }
}

/// The reference answers 200 for an id no session has: there is no 404 on this route.
#[tokio::test]
async fn an_unknown_session_is_not_an_error() {
    let (answer, seen) = stop_with(None, "/api/sessions/no-such-session/stop", r#"{"mode":"hard"}"#).await;
    assert_eq!(answer, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(seen, [("no-such-session".to_owned(), StopMode::Hard)]);
}

#[tokio::test]
async fn a_failed_retirement_is_the_default_500() {
    let (answer, _) = stop_with(Some("boom"), "/api/sessions/s1/stop", "").await;
    assert_eq!(
        answer,
        (StatusCode::INTERNAL_SERVER_ERROR, json!({ "statusCode": 500, "error": "Internal Server Error", "message": "boom" }))
    );
}
