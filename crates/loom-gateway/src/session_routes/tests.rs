use std::sync::Arc;

use axum::http::StatusCode;
use loom_store::Store;
use serde_json::json;

use crate::fixture::{rig_with, Rig};
use crate::{ControlFuture, ResumeFailure, SessionControl, StartFailure, StartKind};

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

type Starts = Arc<std::sync::Mutex<Vec<(String, StartKind)>>>;

/// A session layer that answers every call with one canned failure, or, with none, with the stored row.
struct Stub {
    store: Store,
    failure: Option<ResumeFailure>,
    start_failure: Option<StartFailure>,
    starts: Starts,
}

impl SessionControl for Stub {
    fn start(&self, agent_id: String, kind: StartKind) -> ControlFuture<Result<loom_contract::session::Session, StartFailure>> {
        let (store, failure, calls) = (self.store.clone(), self.start_failure.clone(), Arc::clone(&self.starts));
        Box::pin(async move {
            calls.lock().unwrap().push((agent_id, kind));
            // The failure arrives only after the layer has yielded: the reference's 500-for-an-async-failure bug class (card 9b9a1c4c) was a
            // refusal returned un-awaited inside the mapping try.
            tokio::task::yield_now().await;
            match failure {
                Some(failure) => Err(failure),
                None => Ok(store.session_get("s1".to_owned()).await.unwrap().unwrap()),
            }
        })
    }

    fn resume(&self, session_id: String) -> ControlFuture<Result<loom_contract::session::Session, ResumeFailure>> {
        let (store, failure) = (self.store.clone(), self.failure.clone());
        Box::pin(async move {
            match failure {
                Some(failure) => Err(failure),
                None => Ok(store.session_get(session_id).await.unwrap().unwrap()),
            }
        })
    }

    fn restore(&self, _: String) -> ControlFuture<Result<(), ResumeFailure>> {
        let failure = self.failure.clone();
        Box::pin(async move { failure.map_or(Ok(()), Err) })
    }
}

async fn rig(failure: Option<ResumeFailure>) -> Rig {
    stubbed(failure, None, Starts::default()).await
}

async fn start_rig(start_failure: Option<StartFailure>) -> (Rig, Starts) {
    let starts = Starts::default();
    (stubbed(None, start_failure, Arc::clone(&starts)).await, starts)
}

async fn stubbed(failure: Option<ResumeFailure>, start_failure: Option<StartFailure>, starts: Starts) -> Rig {
    let r = rig_with(|state| state.sessions = Arc::new(Stub { store: state.store.clone(), failure, start_failure, starts })).await;
    r.add_project(P, "alpha-project", "").await;
    let sql = format!(
        "INSERT INTO agents (id, project_id, name) VALUES ('agent-1', '{P}', 'a');
         INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role)
         VALUES ('s1', '{P}', 'agent-1', '/c', 't', 't', 'exited', 'worker');"
    );
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    r
}

fn held() -> ResumeFailure {
    ResumeFailure::SecondLiveManager { message: "a live manager exists".into(), holder_session_id: "m9".into() }
}

#[tokio::test]
async fn a_resume_answers_each_failure_with_its_own_status() {
    let cases = [
        (ResumeFailure::NotFound, StatusCode::NOT_FOUND, json!({ "error": "session not found" })),
        (
            ResumeFailure::Refusal("session has no engine id to resume".into()),
            StatusCode::CONFLICT,
            json!({ "error": "session has no engine id to resume" }),
        ),
        (ResumeFailure::Barred("barred".into()), StatusCode::CONFLICT, json!({ "error": "barred" })),
        (held(), StatusCode::CONFLICT, json!({ "error": "a live manager exists", "holderSessionId": "m9" })),
        (
            ResumeFailure::Other("boom".into()),
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "statusCode": 500, "error": "Internal Server Error", "message": "boom" }),
        ),
        (ResumeFailure::Unavailable, StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "the session layer is not available" })),
    ];
    for (failure, status, body) in cases {
        let r = rig(Some(failure.clone())).await;
        assert_eq!(r.call("POST", "/api/sessions/s1/resume", "").await, (status, body), "{failure:?}");
    }
}

#[tokio::test]
async fn a_resume_that_succeeds_answers_the_row() {
    let r = rig(None).await;
    let (status, body) = r.call("POST", "/api/sessions/s1/resume", "").await;
    assert_eq!((status, body["id"].clone(), body["role"].clone()), (StatusCode::OK, json!("s1"), json!("worker")));
}

#[tokio::test]
async fn a_restore_of_an_unknown_session_is_a_404_before_the_session_layer_is_asked() {
    let r = rig(Some(ResumeFailure::Other("never reached".into()))).await;
    let (status, body) = r.call("POST", "/api/sessions/nope/restore", "").await;
    assert_eq!((status, body), (StatusCode::NOT_FOUND, json!({ "error": "session not found" })));
}

/// The barred-manager and setup-sibling refusals are a 409 on `/resume` and fall to a 400 on `/restore`, as in the reference.
#[tokio::test]
async fn a_restore_answers_each_failure_with_its_own_status() {
    let cases = [
        (ResumeFailure::Refusal("no longer resumable".into()), StatusCode::CONFLICT, json!({ "error": "no longer resumable" })),
        (held(), StatusCode::CONFLICT, json!({ "error": "a live manager exists", "holderSessionId": "m9" })),
        (ResumeFailure::Barred("barred".into()), StatusCode::BAD_REQUEST, json!({ "error": "barred" })),
        (ResumeFailure::Other("boom".into()), StatusCode::BAD_REQUEST, json!({ "error": "boom" })),
        (ResumeFailure::NotFound, StatusCode::BAD_REQUEST, json!({ "error": "session not found" })),
    ];
    for (failure, status, body) in cases {
        let r = rig(Some(failure.clone())).await;
        assert_eq!(r.call("POST", "/api/sessions/s1/restore", "").await, (status, body), "{failure:?}");
    }
}

const START: &str = "/api/agents/agent-1/sessions";

#[tokio::test]
async fn a_start_answers_each_failure_with_its_own_status() {
    let cases = [
        (StartFailure::AgentNotFound, StatusCode::NOT_FOUND, json!({ "error": "agent not found" })),
        (
            StartFailure::SecondLiveManager { message: "a live manager exists".into(), holder_session_id: "m9".into() },
            StatusCode::CONFLICT,
            json!({ "error": "a live manager exists", "holderSessionId": "m9" }),
        ),
        (StartFailure::Refused("refused by a kill".into()), StatusCode::CONFLICT, json!({ "error": "refused by a kill" })),
        (
            StartFailure::Other("boom".into()),
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "statusCode": 500, "error": "Internal Server Error", "message": "boom" }),
        ),
        (StartFailure::Unavailable, StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "the session layer is not available" })),
    ];
    for (failure, status, body) in cases {
        let (r, _) = start_rig(Some(failure.clone())).await;
        assert_eq!(r.call("POST", START, "").await, (status, body), "{failure:?}");
    }
}

#[tokio::test]
async fn a_start_that_succeeds_answers_the_row() {
    let (r, starts) = start_rig(None).await;
    let (status, body) = r.call("POST", START, r#"{"role":"manager"}"#).await;
    assert_eq!((status, body["id"].clone()), (StatusCode::OK, json!("s1")));
    assert_eq!(*starts.lock().unwrap(), [("agent-1".to_owned(), StartKind::Manager)]);
}

/// The reference's ladder: `manager` and `plain` are named starts, and everything else that is not refused or an elevated role (absent, empty,
/// unknown, differently cased, not text) is the profile's own start, never a refusal.
#[tokio::test]
async fn a_start_dispatches_on_the_role_as_the_reference_does() {
    let cases = [
        ("", StartKind::Auto),
        ("{}", StartKind::Auto),
        (r#"{"role":null}"#, StartKind::Auto),
        (r#"{"role":""}"#, StartKind::Auto),
        (r#"{"role":"worker"}"#, StartKind::Auto),
        (r#"{"role":"Manager"}"#, StartKind::Auto),
        (r#"{"role":5}"#, StartKind::Auto),
        (r#"{"role":["manager"]}"#, StartKind::Auto),
        (r#"["manager"]"#, StartKind::Auto),
        (r#"{"role":"plain"}"#, StartKind::Plain),
        (r#"{"role":"manager"}"#, StartKind::Manager),
    ];
    for (request, kind) in cases {
        let (r, starts) = start_rig(None).await;
        assert_eq!(r.call("POST", START, request).await.0, StatusCode::OK, "{request}");
        assert_eq!(*starts.lock().unwrap(), [("agent-1".to_owned(), kind)], "{request}");
    }
}

#[tokio::test]
async fn a_run_or_retired_operator_role_is_refused_before_the_session_layer_is_asked() {
    let cases = [
        ("run", "the 'run' session kind is not human-spawnable; Agent Runs are started internally (R3 adds the keyed trigger)"),
        ("operator", "the 'operator' session role was retired"),
    ];
    for (role, message) in cases {
        let (r, starts) = start_rig(None).await;
        let request = format!(r#"{{"role":"{role}"}}"#);
        assert_eq!(r.call("POST", START, &request).await, (StatusCode::BAD_REQUEST, json!({ "error": message })), "{role}");
        assert!(starts.lock().unwrap().is_empty(), "{role}");
    }
}

/// The four elevated starts are not built here (card C): each answers the gateway's own not-built text and asks nothing of the session layer.
#[tokio::test]
async fn an_elevated_role_start_is_answered_as_not_built() {
    for role in ["platform", "auditor", "workspace-auditor", "setup"] {
        let (r, starts) = start_rig(None).await;
        let request = format!(r#"{{"role":"{role}"}}"#);
        let expected = json!({ "error": format!("not supported by this build yet: starting a {role} session") });
        assert_eq!(r.call("POST", START, &request).await, (StatusCode::NOT_IMPLEMENTED, expected), "{role}");
        assert!(starts.lock().unwrap().is_empty(), "{role}");
    }
}

#[tokio::test]
async fn a_restore_that_succeeds_names_the_session() {
    let r = rig(None).await;
    let (status, body) = r.call("POST", "/api/sessions/s1/restore", "").await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "restored": "s1" })));
}
