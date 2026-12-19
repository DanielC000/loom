use std::sync::Mutex;

use serde_json::json;

use super::*;
use crate::recycle_me::{ReattemptFuture, RecycleFuture};

/// A recycler that records what a reattempt asked and answers from a script.
struct Recorder {
    asked: Mutex<Vec<(String, String)>>,
    answer: Result<Reattempted, RecycleRefusal>,
}

impl Recorder {
    fn answering(answer: Result<Reattempted, RecycleRefusal>) -> Self {
        Self { asked: Mutex::default(), answer }
    }
}

impl ManagerRecycler for Recorder {
    fn recycle_manager(&self, _: String, _: String) -> RecycleFuture {
        Box::pin(async { Err(RecycleRefusal { message: "not asked".to_owned(), barred: false }) })
    }

    fn reattempt_manager(&self, manager_session_id: String, handoff_note: String) -> ReattemptFuture {
        self.asked.lock().unwrap().push((manager_session_id, handoff_note));
        let answer = self.answer.clone();
        Box::pin(async move { answer })
    }
}

fn manager() -> McpCaller {
    McpCaller::checked("mgr-1", "p", Some(SessionRole::Manager))
}

async fn call(recycler: &Recorder, raw: Value) -> Result<ToolOutput, McpError> {
    recycle_reattempt(recycler, &manager(), raw.as_object().cloned()).await
}

fn text(out: ToolOutput) -> Value {
    match out {
        ToolOutput::Text(t) => serde_json::from_str(&t).unwrap(),
        ToolOutput::Error(t) => panic!("a tool error: {t}"),
    }
}

#[tokio::test]
async fn a_resolved_reattempt_answers_the_workers_moved_and_the_successor() {
    let recycler = Recorder::answering(Ok(Reattempted::Resolved { reparented_workers: 2, successor_id: "s-1".into() }));
    let out = text(call(&recycler, json!({ "handoffNote": "carry on" })).await.unwrap());
    assert_eq!(out, json!({ "outcome": "resolved", "reparentedWorkers": 2, "successorId": "s-1" }));
    assert_eq!(
        *recycler.asked.lock().unwrap(),
        [("mgr-1".to_owned(), "carry on".to_owned())],
        "the caller is the predecessor and the note travels whole"
    );
}

#[tokio::test]
async fn a_still_split_reattempt_names_the_failed_steps() {
    let recycler = Recorder::answering(Ok(Reattempted::StillSplit { failed_steps: vec!["wakes".into()], successor_id: "s-1".into() }));
    let out = text(call(&recycler, json!({ "handoffNote": "n" })).await.unwrap());
    assert_eq!(out, json!({ "outcome": "still-split", "failedSteps": ["wakes"], "successorId": "s-1" }));
}

#[tokio::test]
async fn a_reclaimed_reattempt_names_only_the_successor() {
    let recycler = Recorder::answering(Ok(Reattempted::Reclaimed { successor_id: "s-1".into() }));
    assert_eq!(
        text(call(&recycler, json!({ "handoffNote": "n" })).await.unwrap()),
        json!({ "outcome": "reclaimed", "successorId": "s-1" })
    );
}

#[tokio::test]
async fn a_refusal_is_answered_as_an_error_with_its_text() {
    let recycler =
        Recorder::answering(Err(RecycleRefusal { message: "recycle_reattempt: this session is not live".into(), barred: false }));
    let out = text(call(&recycler, json!({ "handoffNote": "n" })).await.unwrap());
    assert_eq!(out, json!({ "error": "recycle_reattempt: this session is not live" }));
}

#[tokio::test]
async fn the_note_is_required_and_no_other_argument_is_accepted() {
    let recycler = Recorder::answering(Ok(Reattempted::Reclaimed { successor_id: "s".into() }));
    assert!(call(&recycler, json!({})).await.is_err(), "a missing note is a bad request, as the schema says");
    assert!(call(&recycler, json!({ "handoffNote": "n", "extra": 1 })).await.is_err(), "the schema is strict");
    assert!(recycler.asked.lock().unwrap().is_empty(), "nothing was asked of the recycler");
}

#[tokio::test]
async fn a_null_note_and_a_call_with_no_arguments_are_bad_requests_never_asked_of_the_recycler() {
    let recycler = Recorder::answering(Ok(Reattempted::Reclaimed { successor_id: "s".into() }));
    assert!(call(&recycler, json!({ "handoffNote": null })).await.is_err(), "the reference's z.string() refuses a null");
    let bare = recycle_reattempt(&recycler, &manager(), None).await;
    assert!(bare.is_err(), "no arguments at all is a missing note");
    assert!(recycler.asked.lock().unwrap().is_empty(), "nothing was asked of the recycler");
}

#[tokio::test]
async fn only_a_manager_may_reattempt() {
    let recycler = Recorder::answering(Ok(Reattempted::Reclaimed { successor_id: "s".into() }));
    for role in [Some(SessionRole::Worker), Some(SessionRole::Platform), None] {
        let who = McpCaller::checked("s", "p", role.clone());
        let raw = json!({ "handoffNote": "x" }).as_object().cloned();
        assert!(recycle_reattempt(&recycler, &who, raw).await.is_err(), "{role:?}");
    }
    assert!(recycler.asked.lock().unwrap().is_empty());
}
