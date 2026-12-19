//! The two clear routes over a recording control: what they answer, and that a refusal's text reaches the human.

use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use serde_json::json;

use crate::fixture::{rig_with, Rig};
use crate::{ControlFuture, HoldCleared, UsageControl};

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

#[derive(Default)]
struct Recording {
    calls: Mutex<Vec<String>>,
    refusal: Option<String>,
    resumed: usize,
}

impl UsageControl for Arc<Recording> {
    fn clear_hold(&self) -> ControlFuture<Result<HoldCleared, String>> {
        self.calls.lock().unwrap().push("hold".to_owned());
        let answer = self.refusal.clone().map_or(Ok(HoldCleared { resumed: self.resumed }), Err);
        Box::pin(async move { answer })
    }

    fn clear_session(&self, session_id: String) -> ControlFuture<Result<(), String>> {
        self.calls.lock().unwrap().push(session_id);
        let answer = self.refusal.clone().map_or(Ok(()), Err);
        Box::pin(async move { answer })
    }
}

async fn rig(control: &Arc<Recording>) -> Rig {
    let control = Arc::clone(control);
    let r = rig_with(move |state| state.usage = Arc::new(control)).await;
    r.add_project(P, "alpha-project", "").await;
    let sql = format!(
        "INSERT INTO agents (id, project_id, name) VALUES ('agent-1', '{P}', 'a');
         INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role)
         VALUES ('s1', '{P}', 'agent-1', '/c', 't', 't', 'live', 'worker');"
    );
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    r
}

#[tokio::test]
async fn a_global_clear_answers_cleared_and_how_many_sessions_were_resumed() {
    let control = Arc::new(Recording { resumed: 3, ..Recording::default() });
    let r = rig(&control).await;
    assert_eq!(r.call("POST", "/api/usage/clear-hold", "").await, (StatusCode::OK, json!({ "cleared": true, "resumed": 3 })));
    assert_eq!(*control.calls.lock().unwrap(), ["hold"]);
}

/// A record that cannot be cleared reaches the human as its own text with a non-2xx, so the button does not fail silently while the gate stays held.
#[tokio::test]
async fn a_global_clear_that_cannot_drop_the_record_answers_its_text_and_not_a_success() {
    let control =
        Arc::new(Recording { refusal: Some("the record is a directory with contents and is not removed".into()), ..Recording::default() });
    let r = rig(&control).await;
    let (status, body) = r.call("POST", "/api/usage/clear-hold", "").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(body.to_string().contains("directory with contents"), "{body}");
    assert!(body.get("cleared").is_none(), "{body}");
}

#[tokio::test]
async fn a_session_clear_answers_the_updated_session() {
    let control = Arc::new(Recording::default());
    let r = rig(&control).await;
    let (status, body) = r.call("POST", "/api/sessions/s1/rate-limit/clear", "").await;
    assert_eq!((status, body["id"].clone(), body["role"].clone()), (StatusCode::OK, json!("s1"), json!("worker")));
    assert_eq!(*control.calls.lock().unwrap(), ["s1"]);
}

#[tokio::test]
async fn a_session_clear_of_an_unknown_session_is_a_404_and_asks_nothing_of_the_control() {
    let control = Arc::new(Recording::default());
    let r = rig(&control).await;
    assert_eq!(
        r.call("POST", "/api/sessions/nope/rate-limit/clear", "").await,
        (StatusCode::NOT_FOUND, json!({ "error": "session not found" }))
    );
    assert!(control.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_session_clear_that_cannot_drop_the_record_answers_its_text() {
    let control = Arc::new(Recording { refusal: Some("permission denied".into()), ..Recording::default() });
    let r = rig(&control).await;
    let (status, body) = r.call("POST", "/api/sessions/s1/rate-limit/clear", "").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(body.to_string().contains("permission denied"), "{body}");
}
